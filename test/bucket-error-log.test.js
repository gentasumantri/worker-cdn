import assert from "node:assert/strict"
import { afterEach, beforeEach, test } from "node:test"
import worker from "../src/index.js"
import { createScenario } from "./helpers/harness.js"

const XML = "<?xml version='1.0'?><Error><Code>AccessDenied</Code><Message>Cap exceeded for today</Message></Error>"

let current
let logged
let realError
beforeEach(() => {
  logged = []
  realError = console.error
  console.error = (...args) => logged.push(args)
})
afterEach(() => {
  console.error = realError
  current?.restore()
})

function scenario(bucketStatus, body = XML) {
  current?.restore()
  current = createScenario("s3", { bucketStatus })
  const inner = globalThis.fetch
  globalThis.fetch = async (...args) => {
    const response = await inner(...args)
    return new Response(body, { status: response.status })
  }
  return current
}

const secrets = ["X-Amz-Signature", "X-Amz-Credential", "X-Amz-Date", "X-Amz-Expires", "abc", "?"]

test("logs failed bucket calls with status, path, code and message, and leaks no query", async () => {
  for (const status of [403, 429, 500, 502, 503, 599]) {
    for (const kind of ["public", "private"]) {
      const s = scenario(status)
      const target = kind === "public" ? "/public/a.bin" : s.privatePath("/private/a.bin")
      const { response, body } = await s.request(worker, target)
      assert.equal(response.status, status)
      assert.equal(new TextDecoder().decode(body), XML)
      assert.equal(logged.length, 1, `${status} ${kind}`)
      assert.equal(logged[0].length, 2)
      assert.equal(logged[0][0], "bucket error")
      assert.deepEqual(logged[0][1], {
        status,
        path: `/${kind}/a.bin`,
        code: "AccessDenied",
        message: "Cap exceeded for today",
      })
      const text = JSON.stringify(logged)
      for (const secret of secrets) assert.ok(!text.includes(secret), `${secret} leaked`)
      logged.length = 0
    }
  }
})

test("code and message are undefined when the body has none, and HEAD still logs", async () => {
  for (const [method, body] of [
    ["GET", ""],
    ["HEAD", ""],
    ["GET", "<Error/>"],
  ]) {
    const s = scenario(503, body)
    const { response } = await s.request(worker, "/public/a.bin", { method })
    assert.equal(response.status, 503)
    assert.equal(logged.length, 1)
    assert.equal(logged[0][1].status, 503)
    assert.equal(logged[0][1].code, undefined)
    assert.equal(logged[0][1].message, undefined)
    logged.length = 0
  }
})

test("no log for success, 404, other statuses, or requests the Worker rejects itself", async () => {
  for (const status of [undefined, 404, 400, 416]) {
    const s = scenario(status)
    await s.request(worker, "/public/a.bin")
    await s.request(worker, s.privatePath("/private/a.bin"))
    await s.request(worker, "/public/a.bin", { headers: { Range: "bytes=0-9" } })
    assert.equal(logged.length, 0, `status ${status}`)
  }
  const s = scenario(403)
  await s.request(worker, s.privatePath("/private/a.bin", { unsigned: true }))
  await s.request(worker, s.privatePath("/private/a.bin", { expiresIn: -10 }))
  await s.request(worker, "/public/a.bin", { method: "POST" })
  await s.request(worker, "/private/a.bin", { method: "PUT" })
  assert.equal(s.bucketCalls.length, 0)
  assert.equal(logged.length, 0)
})
