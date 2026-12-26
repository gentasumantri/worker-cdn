import assert from "node:assert/strict"
import { afterEach, beforeEach, mock, test } from "node:test"
import worker from "../src/index.js"
import { CONTENT, createScenario } from "./helpers/harness.js"

const SECRET_URL = "https://bucket.example.com/private/a.bin?X-Amz-Signature=abc&X-Amz-Credential=AKIADUMMY"
const SECURITY = ["X-Content-Type-Options", "Content-Security-Policy", "Cross-Origin-Resource-Policy"]
const tick = () => new Promise((resolve) => setImmediate(resolve))
const CAP_MS = 15_000
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout

function capped(promise) {
  return new Promise((resolve) => {
    const timer = realSetTimeout(() => resolve(undefined), CAP_MS)
    promise.then(
      (value) => (realClearTimeout(timer), resolve({ value })),
      (error) => (realClearTimeout(timer), resolve({ error })),
    )
  })
}

let current
let logged
let realError
let pending
beforeEach(() => {
  logged = []
  pending = []
  realError = console.error
  console.error = (...args) => logged.push(args)
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(async () => {
  mock.timers.tick(60_000)
  await Promise.all(pending.map((run) => capped(run)))
  mock.timers.reset()
  console.error = realError
  current?.restore()
})

function withBucket(bucketFetch) {
  current = createScenario("s3")
  current.fetchCalls = 0
  current.bucketCalled = new Promise((resolve) => (current.markCalled = resolve))
  globalThis.fetch = (...args) => {
    current.fetchCalls++
    current.markCalled()
    return bucketFetch(...args)
  }
  return current
}

async function untilBucketCalled(s) {
  const reached = await capped(s.bucketCalled)
  assert.ok(reached, "Worker never called the bucket")
  assert.equal(s.fetchCalls, 1, "Worker called the bucket once")
}

function abortable(signal, onAbort) {
  signal?.addEventListener("abort", () => onAbort(signal.reason ?? new Error("aborted")))
}

const hangingFetch = (_input, init) => new Promise((_resolve, reject) => abortable(init?.signal, reject))

const settle = capped

function start(s, path, init = {}) {
  const run = s.request(worker, path, init)
  pending.push(run)
  return run
}

function assertErrorResponse(response, body, status, method) {
  assert.equal(response.status, status)
  assert.equal(response.headers.get("Cache-Control"), "no-store")
  for (const name of SECURITY) assert.ok(response.headers.get(name), `${name} missing`)
  if (method === "HEAD") assert.equal(body.length, 0)
}

function assertLoggedOnce(status, path) {
  assert.equal(logged.length, 1, "one log entry")
  assert.equal(logged[0].length, 2)
  assert.equal(logged[0][0], "bucket error")
  assert.equal(logged[0][1].status, status)
  assert.equal(logged[0][1].path, path)
  assert.ok("code" in logged[0][1] && "message" in logged[0][1])
  const text = JSON.stringify(logged)
  for (const secret of ["X-Amz-Signature", "X-Amz-Credential", "AKIADUMMY", "abc", "?"]) {
    assert.ok(!text.includes(secret), `${secret} leaked`)
  }
}

const targets = [
  ["public", "/public/a.bin", () => "/public/a.bin"],
  ["private", "/private/a.bin", (s) => s.privatePath("/private/a.bin")],
]

test("no headers within 10s gives 504, not before", async () => {
  for (const [kind, logPath, pathFor] of targets) {
    for (const method of ["GET", "HEAD"]) {
      const s = withBucket(hangingFetch)
      const run = start(s, pathFor(s), { method })
      await untilBucketCalled(s)
      mock.timers.tick(9999)
      await tick()
      assert.equal(logged.length, 0, `${kind} ${method}: answered before 10s`)
      mock.timers.tick(1)
      const result = await settle(run)
      assert.ok(result, `${kind} ${method}: still hanging after 10s`)
      assert.ok(!result.error, `${kind} ${method}: threw ${result.error}`)
      assertErrorResponse(result.value.response, result.value.body, 504, method)
      assertLoggedOnce(504, logPath)
      logged.length = 0
      current.restore()
    }
  }
})

test("a throwing bucket fetch gives 502, even when the error carries the full URL", async () => {
  for (const [kind, logPath, pathFor] of targets) {
    for (const method of ["GET", "HEAD"]) {
      const s = withBucket(async () => {
        throw new TypeError(`fetch failed for ${SECRET_URL}`)
      })
      const result = await settle(start(s, pathFor(s), { method }))
      assert.ok(result, `${kind} ${method}: hung`)
      assert.ok(!result.error, `${kind} ${method}: Worker threw ${result.error}`)
      assertErrorResponse(result.value.response, result.value.body, 502, method)
      assertLoggedOnce(502, logPath)
      logged.length = 0
      current.restore()
    }
  }
})

test("10s limit covers only the headers: fast headers with a slow body still deliver everything", async () => {
  for (const [kind, , pathFor] of targets) {
    let controller
    const s = withBucket(async (_input, init) => {
      const body = new ReadableStream({
        start(c) {
          controller = c
          abortable(init?.signal, (reason) => c.error(reason))
        },
      })
      return new Response(body, { status: 200, headers: { "Content-Length": String(CONTENT.length) } })
    })
    const run = start(s, pathFor(s))
    await untilBucketCalled(s)
    mock.timers.tick(5000)
    await tick()
    mock.timers.tick(60000)
    await tick()
    controller.enqueue(CONTENT)
    controller.close()
    const result = await settle(run)
    assert.ok(result && !result.error, `${kind}: body was cut off`)
    assert.equal(result.value.response.status, 200)
    assert.deepEqual(result.value.body, CONTENT)
    assert.equal(logged.length, 0)
    current.restore()
  }
})
