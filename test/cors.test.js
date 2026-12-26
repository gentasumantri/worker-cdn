import assert from "node:assert/strict"
import { afterEach, describe, test } from "node:test"
import worker from "../src/index.js"
import { createScenario } from "./helpers/harness.js"

let current
const scenario = (driver, options) => (current = createScenario(driver, options))
afterEach(() => current?.restore())

const APP = "https://app.example.com"
const LOCAL = "http://localhost:3333"
const OTHER = "https://evil.example.com"
const EXPOSED = "Accept-Ranges, Content-Range, Content-Disposition, ETag"
const CORS_LIST = `${APP} , ${LOCAL}`

const withOrigin = (origin, extra = {}) => ({ headers: { Origin: origin, ...extra } })
const corsHeaders = (headers) => [...headers.keys()].filter((name) => name.startsWith("access-control-"))
const varyTokens = (headers) =>
  (headers.get("Vary") ?? "")
    .split(",")
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean)

for (const driver of ["s3", "r2"]) {
  describe(`CORS: ${driver}`, () => {
    const paths = (s) => [
      ["public", "/public/a.bin"],
      ["private", s.privatePath("/private/a.bin")],
    ]

    test("listed origin gets allow and expose headers on GET, HEAD and Range, public and private", async () => {
      const s = scenario(driver, { cors: CORS_LIST })
      for (const [label, path] of paths(s)) {
        for (const origin of [APP, LOCAL]) {
          for (const [method, range, status] of [
            ["GET", undefined, 200],
            ["HEAD", undefined, 200],
            ["GET", "bytes=0-9", 206],
          ]) {
            const init = { method, ...withOrigin(origin, range ? { Range: range } : {}) }
            const { response } = await s.request(worker, path, init)
            const name = `${label} ${method} ${range ?? ""} ${origin}`
            assert.equal(response.status, status, name)
            assert.equal(response.headers.get("Access-Control-Allow-Origin"), origin, name)
            assert.equal(response.headers.get("Access-Control-Expose-Headers"), EXPOSED, name)
            assert.equal(varyTokens(response.headers).filter((t) => t === "origin").length, 1, name)
          }
        }
      }
    })

    test("error statuses and directory 404 carry the CORS headers", async () => {
      const s = scenario(driver, { cors: CORS_LIST })
      const cases = [
        ["/public/missing.bin", {}, 404],
        ["/public/dir/", {}, 404],
        ...(driver === "r2" ? [["/public/a.bin", { Range: "bytes=1000-2000" }, 416]] : []),
        ["/private/a.bin", {}, 403],
      ]
      for (const [path, extra, status] of cases) {
        const { response } = await s.request(worker, path, withOrigin(APP, extra))
        assert.equal(response.status, status, path)
        assert.equal(response.headers.get("Access-Control-Allow-Origin"), APP, path)
        assert.equal(response.headers.get("Access-Control-Expose-Headers"), EXPOSED, path)
        assert.deepEqual(
          varyTokens(response.headers).filter((t) => t === "origin"),
          ["origin"],
          path,
        )
      }
    })

    test("unlisted or missing Origin: no allow header, but Vary: Origin whenever CORS_ORIGINS is set", async () => {
      const s = scenario(driver, { cors: CORS_LIST })
      const lookalikes = [OTHER, `${APP}/`, "https://app.example.com:8443", "http://app.example.com", APP.toUpperCase()]
      for (const [label, path] of paths(s)) {
        for (const init of [{}, ...lookalikes.map((origin) => withOrigin(origin))]) {
          const { response } = await s.request(worker, path, init)
          const name = `${label} ${init.headers?.Origin}`
          assert.equal(response.headers.get("Access-Control-Allow-Origin"), null, name)
          assert.equal(response.headers.get("Access-Control-Expose-Headers"), null, name)
          assert.deepEqual(
            varyTokens(response.headers).filter((t) => t === "origin"),
            ["origin"],
            name,
          )
        }
      }
    })

    test("unset or empty CORS_ORIGINS: no CORS headers, no Vary, OPTIONS is 405", async () => {
      for (const cors of [undefined, ""]) {
        const s = scenario(driver, { cors })
        for (const [, path] of paths(s)) {
          const { response } = await s.request(worker, path, withOrigin(APP))
          assert.deepEqual(corsHeaders(response.headers), [], `${cors}`)
          assert.ok(!varyTokens(response.headers).includes("origin"), `${cors}`)
        }
        const { response, calls } = await s.request(worker, "/public/a.bin", {
          method: "OPTIONS",
          ...withOrigin(APP, { "Access-Control-Request-Method": "GET" }),
        })
        assert.equal(response.status, 405, `${cors}`)
        assert.equal(response.headers.get("Allow"), "GET, HEAD")
        assert.equal(calls.length, 0)
        s.restore()
      }
    })

    test("preflight from a listed origin: 204 with the CORS answer and no bucket call", async () => {
      const s = scenario(driver, { cors: CORS_LIST })
      for (const [label, path] of paths(s)) {
        for (const origin of [APP, LOCAL]) {
          const { response, body, calls } = await s.request(worker, path, {
            method: "OPTIONS",
            ...withOrigin(origin, {
              "Access-Control-Request-Method": "GET",
              "Access-Control-Request-Headers": "range",
            }),
          })
          const name = `${label} ${origin}`
          assert.equal(response.status, 204, name)
          assert.equal(body.length, 0, name)
          assert.equal(response.headers.get("Access-Control-Allow-Origin"), origin, name)
          assert.equal(response.headers.get("Access-Control-Allow-Methods"), "GET, HEAD", name)
          assert.equal(
            response.headers.get("Access-Control-Allow-Headers"),
            "Range, If-None-Match, If-Modified-Since, If-Range",
            name,
          )
          assert.equal(response.headers.get("Access-Control-Max-Age"), "7200", name)
          assert.equal(response.headers.get("Vary"), "Origin", name)
          assert.equal(calls.length, 0, name)
        }
      }
    })

    test("other OPTIONS requests get 405 with Allow and no bucket call", async () => {
      const s = scenario(driver, { cors: CORS_LIST })
      const cases = [
        withOrigin(OTHER, { "Access-Control-Request-Method": "GET" }),
        withOrigin(APP),
        { headers: { "Access-Control-Request-Method": "GET" } },
        {},
      ]
      for (const [, path] of paths(s)) {
        for (const init of cases) {
          const { response, calls } = await s.request(worker, path, { method: "OPTIONS", ...init })
          const name = JSON.stringify(init)
          assert.equal(response.status, 405, name)
          assert.equal(response.headers.get("Allow"), "GET, HEAD", name)
          assert.equal(response.headers.get("Access-Control-Allow-Origin"), null, name)
          assert.equal(calls.length, 0, name)
        }
      }
    })

    test("one cached public copy serves two origins, each with its own allow header", async () => {
      const s = scenario(driver, { cors: CORS_LIST })
      const first = await s.request(worker, "/public/a.bin")
      assert.equal(first.response.headers.get("Access-Control-Allow-Origin"), null)
      const app = await s.request(worker, "/public/a.bin", withOrigin(APP))
      const local = await s.request(worker, "/public/a.bin", withOrigin(LOCAL))
      const other = await s.request(worker, "/public/a.bin", withOrigin(OTHER))
      assert.equal(app.response.headers.get("Access-Control-Allow-Origin"), APP)
      assert.equal(local.response.headers.get("Access-Control-Allow-Origin"), LOCAL)
      assert.equal(other.response.headers.get("Access-Control-Allow-Origin"), null)
      if (driver === "r2") {
        assert.equal(s.puts.length, 1)
        assert.equal(s.cacheHits, 3)
        assert.equal(s.bucketCalls.length, 1)
      } else {
        const [a, b, c, d] = s.bucketCalls
        for (const call of [b, c, d]) {
          assert.equal(call.url.href, a.url.href)
          assert.deepEqual(call.cf, a.cf)
        }
      }
    })
  })
}

describe("CORS: s3 bucket headers", () => {
  test("bucket Access-Control-* headers are removed and Vary from the bucket is kept once", async () => {
    const bucketHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Expose-Headers": "x-amz-meta-secret",
      Vary: "Accept-Encoding, Origin",
    }
    const s = scenario("s3", { cors: CORS_LIST, bucketHeaders })
    for (const path of ["/public/a.bin", s.privatePath("/private/a.bin"), "/public/missing.bin"]) {
      for (const origin of [APP, OTHER]) {
        const { response } = await s.request(worker, path, withOrigin(origin))
        const allowed = origin === APP
        assert.equal(response.headers.get("Access-Control-Allow-Origin"), allowed ? APP : null, path)
        assert.equal(response.headers.get("Access-Control-Allow-Credentials"), null, path)
        assert.equal(response.headers.get("Access-Control-Expose-Headers"), allowed ? EXPOSED : null, path)
        assert.deepEqual(varyTokens(response.headers), ["accept-encoding", "origin"], path)
      }
    }
  })

  test("bucket Access-Control-* headers are removed even when CORS_ORIGINS is unset", async () => {
    const s = scenario("s3", { bucketHeaders: { "Access-Control-Allow-Origin": "*" } })
    const { response } = await s.request(worker, "/public/a.bin", withOrigin(APP))
    assert.deepEqual(corsHeaders(response.headers), [])
  })

  test("Vary from the bucket gets Origin appended", async () => {
    const s = scenario("s3", { cors: APP, bucketHeaders: { Vary: "Accept-Encoding" } })
    const { response } = await s.request(worker, "/public/a.bin")
    assert.deepEqual(varyTokens(response.headers), ["accept-encoding", "origin"])
  })

  test("Origin is never forwarded to the bucket, public or private", async () => {
    const s = scenario("s3", { cors: APP })
    for (const path of ["/public/a.bin", s.privatePath("/private/a.bin")]) {
      const { calls } = await s.request(worker, path, withOrigin(APP))
      assert.equal(calls.length, 1, path)
      assert.equal(calls[0].headers.get("Origin"), null, path)
    }
  })

  test("bucket error statuses carry the CORS headers", async () => {
    for (const status of [403, 416, 500, 503]) {
      const s = scenario("s3", { cors: APP, bucketStatus: status })
      for (const path of ["/public/a.bin", s.privatePath("/private/a.bin")]) {
        const { response } = await s.request(worker, path, withOrigin(APP))
        assert.equal(response.status, status, path)
        assert.equal(response.headers.get("Access-Control-Allow-Origin"), APP, `${status} ${path}`)
        assert.deepEqual(varyTokens(response.headers), ["origin"], `${status} ${path}`)
      }
      s.restore()
    }
  })
})

describe("CORS: r2 cached copy", () => {
  test("Access-Control-* headers on a cached copy are replaced by the Worker's own", async () => {
    const s = scenario("r2", { cors: APP })
    await s.request(worker, "/public/a.bin")
    const [key, entry] = [...s.store.entries()][0]
    const headers = new Headers(entry.headers)
    headers.set("Access-Control-Allow-Origin", "*")
    headers.set("Access-Control-Allow-Credentials", "true")
    s.store.set(key, new Response(await entry.clone().arrayBuffer(), { status: entry.status, headers }))
    for (const origin of [APP, OTHER]) {
      const { response } = await s.request(worker, "/public/a.bin", withOrigin(origin))
      assert.equal(response.headers.get("Access-Control-Allow-Origin"), origin === APP ? APP : null)
      assert.equal(response.headers.get("Access-Control-Allow-Credentials"), null)
    }
    assert.equal(s.cacheHits, 2)
  })
})
