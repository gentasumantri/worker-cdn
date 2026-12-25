import assert from "node:assert/strict"
import { afterEach, beforeEach, test } from "node:test"
import worker from "../src/index.js"
import { CONTENT, createScenario } from "./helpers/harness.js"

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

function scenario() {
  current?.restore()
  current = createScenario("r2")
  return current
}

function assertSecurityHeaders(response) {
  assert.equal(
    response.headers.get("Content-Security-Policy"),
    "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  )
  assert.equal(response.headers.get("Cross-Origin-Resource-Policy"), "cross-origin")
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff")
}

function target(s, kind) {
  return kind === "public" ? "/public/a.bin" : s.privatePath("/private/a.bin")
}

test("range start at or beyond the size gives 416 no-store, no log, nothing cached", async () => {
  for (const kind of ["public", "private"]) {
    for (const start of [CONTENT.length, CONTENT.length + 50]) {
      const s = scenario()
      const { response } = await s.request(worker, target(s, kind), { headers: { Range: `bytes=${start}-` } })
      assert.equal(response.status, 416, `${kind} ${start}`)
      assertSecurityHeaders(response)
      assert.equal(response.headers.get("Cache-Control"), "no-store")
      assert.equal(logged.length, 0)
      assert.equal(s.puts.length, 0)
    }
  }
})

test("other bucket failures give 502 no-store with one log line, never a crash", async () => {
  const cases = [
    { method: "GET", op: "get", message: "internal error (10001)", code: "10001" },
    { method: "GET", op: "get", message: "R2 unavailable", code: undefined, range: "bytes=0-9" },
    { method: "HEAD", op: "head", message: "head failed (10043)", code: "10043" },
    { method: "HEAD", op: "head", message: "no code here", code: undefined },
  ]
  for (const kind of ["public", "private"]) {
    for (const c of cases) {
      const s = scenario()
      s.env.BUCKET[c.op] = async () => {
        throw new Error(c.message)
      }
      const headers = c.range ? { Range: c.range } : {}
      const { response } = await s.request(worker, target(s, kind), { method: c.method, headers })
      assert.equal(response.status, 502, `${kind} ${c.method} ${c.message}`)
      assertSecurityHeaders(response)
      assert.equal(response.headers.get("Cache-Control"), "no-store")
      assert.equal(s.puts.length, 0)
      assert.equal(logged.length, 1)
      assert.equal(logged[0].length, 2)
      assert.equal(logged[0][0], "bucket error")
      assert.deepEqual(logged[0][1], { status: 502, path: `/${kind}/a.bin`, code: c.code, message: c.message })
      const text = JSON.stringify(logged)
      for (const secret of ["exp=", "sig", "?"]) assert.ok(!text.includes(secret), `${secret} leaked`)
      logged.length = 0
    }
  }
})

test("missing object still gives 404 with the old cache headers and no log", async () => {
  const s = scenario()
  const pub = await s.request(worker, "/public/missing.bin")
  assert.equal(pub.response.status, 404)
  assert.equal(pub.response.headers.get("Cache-Control"), "public, max-age=60")
  const priv = await s.request(worker, s.privatePath("/private/missing.bin"))
  assert.equal(priv.response.status, 404)
  assert.equal(priv.response.headers.get("Cache-Control"), "no-store")
  assert.equal(logged.length, 0)
})
