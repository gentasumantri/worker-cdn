import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { afterEach, describe, test } from "node:test"
import worker from "../src/index.js"
import { BUCKET_NAME, CONTENT, HOST, SIGNING_KEY, createScenario, edgeTtlFor } from "./helpers/harness.js"

let current
const scenario = (driver, options) => (current = createScenario(driver, options))
afterEach(() => current?.restore())

const CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox"
const hex = (bytes) => Buffer.from(bytes).toString("hex")

for (const driver of ["s3", "r2"]) {
  describe(`shared behavior: ${driver}`, () => {
    describe("routing", () => {
      for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
        test(`${method} gets 405 with Allow and never contacts the bucket`, async () => {
          const s = scenario(driver)
          for (const path of ["/public/a.bin", "/private/a.bin"]) {
            const { response, calls } = await s.request(worker, path, { method })
            assert.equal(response.status, 405)
            assert.equal(response.headers.get("Allow"), "GET, HEAD")
            assert.equal(calls.length, 0)
          }
        })
      }

      test("root and trailing-slash paths get 404 without contacting the bucket", async () => {
        const s = scenario(driver)
        for (const path of ["/", "/public/", "/public/dir/", "/private/", "/private/dir/", "/public/dir/?x=1"]) {
          const { response, calls } = await s.request(worker, path)
          assert.equal(response.status, 404, path)
          assert.equal(calls.length, 0, path)
        }
      })

      test("a prefix makes only /<prefix>/* public", async () => {
        const s = scenario(driver)
        const pub = await s.request(worker, "/public/a.bin")
        assert.equal(pub.response.headers.get("Cache-Control"), "public, max-age=86400, immutable")
        const priv = await s.request(worker, "/private/a.bin")
        assert.equal(priv.response.headers.get("Cache-Control"), "no-store")
        const lookalike = await s.request(worker, "/publicity/a.bin")
        assert.equal(lookalike.response.headers.get("Cache-Control"), "no-store")
      })

      test('"*" makes every path public', async () => {
        const s = scenario(driver, { prefix: "*" })
        const { response } = await s.request(worker, "/private/a.bin")
        assert.equal(response.status, 200)
        assert.equal(response.headers.get("Cache-Control"), "public, max-age=86400, immutable")
      })

      test("unset prefix makes nothing public", async () => {
        const s = scenario(driver, { prefix: undefined })
        delete s.env.PUBLIC_PATH_PREFIX
        const { response } = await s.request(worker, "/public/a.bin")
        assert.equal(response.headers.get("Cache-Control"), "no-store")
        assert.ok(!/^public/.test(response.headers.get("Cache-Control")))
      })

      test("missing or unknown STORAGE_DRIVER returns 500", async () => {
        const s = scenario(driver)
        delete s.env.STORAGE_DRIVER
        assert.equal((await s.request(worker, "/public/a.bin")).response.status, 500)
        s.env.STORAGE_DRIVER = "gcs"
        assert.equal((await s.request(worker, "/public/a.bin")).response.status, 500)
      })
    })

    describe("public files", () => {
      test("query string is ignored", async () => {
        const s = scenario(driver)
        const results = []
        for (const q of ["?x=1", "?x=2", ""]) results.push(await s.request(worker, `/public/a.bin${q}`))
        for (const r of results) {
          assert.equal(r.response.status, 200)
          assert.deepEqual(r.body, CONTENT)
        }
        if (driver === "s3") {
          const urls = results.flatMap((r) => r.calls.map((c) => c.url.href))
          assert.deepEqual(urls, Array(3).fill(`https://${HOST}/public/a.bin`))
        } else {
          const keys = new Set(s.bucketCalls.map((c) => c.key))
          assert.deepEqual([...keys], ["public/a.bin"])
          assert.equal(new Set(s.puts.map((p) => new URL(p.key).search)).size, 1)
          assert.equal(new Set(s.puts.map((p) => p.key)).size, 1)
          assert.equal(new URL(s.puts[0].key).search, "")
        }
      })

      test("success has long Cache-Control and is stored at the edge", async () => {
        const s = scenario(driver)
        const { response, storedAtEdge } = await s.request(worker, "/public/a.bin")
        assert.equal(response.status, 200)
        assert.equal(response.headers.get("Cache-Control"), "public, max-age=86400, immutable")
        assert.ok(storedAtEdge)
      })

      test("PUBLIC_CACHE_TTL overrides the default", async () => {
        const s = scenario(driver, { ttl: 120 })
        const { response } = await s.request(worker, "/public/a.bin")
        assert.equal(response.headers.get("Cache-Control"), "public, max-age=120, immutable")
      })

      test("missing object is 404, cached for 60 seconds at the edge and in the browser", async () => {
        const s = scenario(driver)
        const { response, storedAtEdge, calls } = await s.request(worker, "/public/nope.bin")
        assert.equal(response.status, 404)
        assert.equal(response.headers.get("Cache-Control"), "public, max-age=60")
        assert.ok(storedAtEdge)
        if (driver === "s3") assert.equal(edgeTtlFor(calls[0].cf, 404), 60)
        else {
          assert.equal(s.puts.at(-1).response.status, 404)
          assert.equal(s.puts.at(-1).response.headers.get("Cache-Control"), "max-age=60")
          const second = await s.request(worker, "/public/nope.bin")
          assert.equal(second.response.status, 404)
          assert.equal(second.calls.length, 0)
        }
      })

      test("range request returns 206 with the requested bytes and Content-Range", async () => {
        const s = scenario(driver)
        const { response, body, storedAtEdge } = await s.request(worker, "/public/a.bin", {
          headers: { Range: "bytes=0-99" },
        })
        assert.equal(response.status, 206)
        assert.deepEqual(body, CONTENT.slice(0, 100))
        assert.equal(response.headers.get("Content-Range"), `bytes 0-99/${CONTENT.length}`)
        if (driver === "r2") assert.ok(!storedAtEdge, "range response must not be stored")
      })

      test("a range request never poisons later full reads", async () => {
        const s = scenario(driver)
        await s.request(worker, "/public/a.bin", { headers: { Range: "bytes=0-99" } })
        const full = await s.request(worker, "/public/a.bin")
        assert.equal(full.response.status, 200)
        assert.deepEqual(full.body, CONTENT)
      })

      test("HEAD matches GET status and headers with an empty body", async () => {
        const s = scenario(driver)
        const head = await s.request(worker, "/public/a.bin", { method: "HEAD" })
        const get = await s.request(worker, "/public/a.bin")
        assert.equal(head.response.status, get.response.status)
        assert.equal(head.body.length, 0)
        assert.deepEqual([...head.response.headers].sort(), [...get.response.headers].sort())
      })

      test("HEAD on a missing object matches GET", async () => {
        const s = scenario(driver)
        const head = await s.request(worker, "/public/nope.bin", { method: "HEAD" })
        const get = await s.request(worker, "/public/nope.bin")
        assert.equal(head.response.status, get.response.status)
        assert.equal(head.response.status, 404)
        assert.equal(head.response.headers.get("Cache-Control"), "public, max-age=60")
        assert.equal(head.response.headers.get("Cache-Control"), get.response.headers.get("Cache-Control"))
        assert.equal(head.body.length, 0)
      })

      test("HEAD never stores an empty body at the edge", async () => {
        const s = scenario(driver)
        await s.request(worker, "/public/a.bin", { method: "HEAD" })
        const get = await s.request(worker, "/public/a.bin")
        assert.deepEqual(get.body, CONTENT)
      })

      test("bucket responses get nosniff, a script-blocking CSP, cross-origin CORP, and no Expires", async () => {
        const s = scenario(driver)
        const cases = [
          ["/public/a.bin", {}],
          ["/public/a.bin", { headers: { Range: "bytes=0-9" } }],
          ["/public/nope.bin", {}],
          ["/public/a.bin", { method: "HEAD" }],
          [s.privatePath("/private/a.bin"), {}],
          [s.privatePath("/private/nope.bin"), {}],
        ]
        for (const [path, init] of cases) {
          const { response } = await s.request(worker, path, init)
          assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff", path)
          assert.equal(response.headers.get("Expires"), null, path)
          assert.equal(response.headers.get("Content-Security-Policy"), CSP, path)
          assert.equal(response.headers.get("Cross-Origin-Resource-Policy"), "cross-origin", path)
        }
      })

      test("responses served from the edge cache keep the security headers", async () => {
        const s = scenario(driver)
        const privatePath = s.privatePath("/private/a.bin")
        for (const path of ["/public/a.bin", privatePath]) {
          await s.request(worker, path)
          for (const method of ["GET", "HEAD"]) {
            const { response } = await s.request(worker, path, { method })
            assert.equal(response.headers.get("Content-Security-Policy"), CSP, `${method} ${path}`)
            assert.equal(response.headers.get("Cross-Origin-Resource-Policy"), "cross-origin", `${method} ${path}`)
            assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff", `${method} ${path}`)
          }
        }
      })
    })

    describe("private files", () => {
      test("live signature: private Cache-Control with seconds left, stored at the edge", async () => {
        const s = scenario(driver)
        const { response, body, storedAtEdge } = await s.request(worker, s.privatePath("/private/a.bin"))
        assert.equal(response.status, 200)
        assert.deepEqual(body, CONTENT)
        const match = /^private, max-age=(\d+)$/.exec(response.headers.get("Cache-Control"))
        assert.ok(match, response.headers.get("Cache-Control"))
        const left = Number(match[1])
        assert.ok(left > 3500 && left <= 3600, `max-age ${left}`)
        assert.ok(storedAtEdge)
      })

      test("unsigned request is no-store and never stored", async () => {
        const s = scenario(driver)
        const { response, storedAtEdge } = await s.request(worker, "/private/a.bin")
        assert.equal(response.headers.get("Cache-Control"), "no-store")
        assert.ok(!storedAtEdge)
      })

      test("expired signature is no-store and never stored", async () => {
        const s = scenario(driver)
        const { response, storedAtEdge } = await s.request(
          worker,
          s.privatePath("/private/a.bin", { expiresIn: -3600 }),
        )
        assert.equal(response.headers.get("Cache-Control"), "no-store")
        assert.ok(!storedAtEdge)
      })

      test("live signature on a missing object is no-store and never stored", async () => {
        const s = scenario(driver)
        const { response, storedAtEdge } = await s.request(worker, s.privatePath("/private/nope.bin"))
        assert.equal(response.status, 404)
        assert.equal(response.headers.get("Cache-Control"), "no-store")
        assert.ok(!storedAtEdge)
      })

      test("HEAD on a live private link has an empty body", async () => {
        const s = scenario(driver)
        const { response, body } = await s.request(worker, s.privatePath("/private/a.bin"), { method: "HEAD" })
        assert.equal(response.status, 200)
        assert.equal(body.length, 0)
      })
    })
  })
}

describe("s3 driver", () => {
  test("private requests that cannot succeed are 403, no-store, with zero bucket calls", async () => {
    const s = scenario("s3")
    const live = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "")
    const old = "20200101T000000Z"
    const queries = [
      "",
      `X-Amz-Date=${live}&X-Amz-Expires=3600`,
      `X-Amz-Date=${live}&X-Amz-Expires=3600&X-Amz-Signature=`,
      `X-Amz-Expires=3600&X-Amz-Signature=abc`,
      `X-Amz-Date=${live}&X-Amz-Signature=abc`,
      `X-Amz-Date=garbage&X-Amz-Expires=3600&X-Amz-Signature=abc`,
      `X-Amz-Date=${live}&X-Amz-Expires=soon&X-Amz-Signature=abc`,
      `X-Amz-Date=${old}&X-Amz-Expires=3600&X-Amz-Signature=abc`,
    ]
    for (const method of ["GET", "HEAD"]) {
      for (const query of queries) {
        const { response, calls } = await s.request(worker, `/private/a.bin?${query}`, { method })
        const label = `${method} ?${query}`
        assert.equal(response.status, 403, label)
        assert.equal(response.headers.get("Cache-Control"), "no-store", label)
        assert.equal(calls.length, 0, label)
      }
    }
  })

  test("public read is a signed GET to the virtual-host URL", async () => {
    const s = scenario("s3")
    const { calls } = await s.request(worker, "/public/a.bin")
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url.href, `https://${HOST}/public/a.bin`)
    assert.equal(calls[0].method, "GET")
    assert.ok(calls[0].headers.get("Authorization"))
  })

  test("path style prefixes the bucket on public and private reads", async () => {
    const s = scenario("s3", {
      pathStyle: true,
      objects: { "public/a.bin": CONTENT, "private/a.bin": CONTENT },
    })
    const pub = await s.request(worker, "/public/a.bin")
    assert.equal(pub.calls[0].url.href, `https://${HOST}/${BUCKET_NAME}/public/a.bin`)
    assert.ok(pub.calls[0].headers.get("Authorization"))
    assert.equal(pub.response.status, 200)
    const path = s.privatePath("/private/a.bin")
    const priv = await s.request(worker, path)
    assert.equal(priv.calls[0].url.href, `https://${HOST}/${BUCKET_NAME}${path}`)
    assert.equal(priv.response.status, 200)
  })

  test("STORAGE_FORCE_PATH_STYLE=false ignores STORAGE_BUCKET", async () => {
    const s = scenario("s3")
    s.env.STORAGE_BUCKET = BUCKET_NAME
    const { calls } = await s.request(worker, "/public/a.bin")
    assert.equal(calls[0].url.href, `https://${HOST}/public/a.bin`)
  })

  test("client Range header reaches the bucket on public reads", async () => {
    const s = scenario("s3")
    const { calls } = await s.request(worker, "/public/a.bin", { headers: { Range: "bytes=0-99" } })
    assert.equal(calls[0].headers.get("range"), "bytes=0-99")
  })

  test("private requests forward URL, host and Range unchanged, a HEAD as GET", async () => {
    const s = scenario("s3")
    const path = s.privatePath("/private/a.bin") + "&response-content-type=image%2Fjpeg"
    const { calls } = await s.request(worker, path, {
      method: "HEAD",
      headers: { Range: "bytes=0-9" },
    })
    assert.equal(calls[0].url.pathname + calls[0].url.search, path)
    assert.equal(calls[0].url.host, HOST)
    assert.equal(calls[0].method, "GET")
    assert.equal(calls[0].headers.get("range"), "bytes=0-9")
  })

  test("private HEAD is sent to the bucket as GET and answers like GET with an empty body", async () => {
    const cases = [
      { init: {}, status: 200 },
      { init: { headers: { Range: "bytes=0-9" } }, status: 206 },
      { init: {}, status: 404, bucketStatus: 404 },
      { init: {}, status: 500, bucketStatus: 500 },
    ]
    for (const { init, status, bucketStatus } of cases) {
      const s = scenario("s3", { bucketStatus })
      const path = s.privatePath("/private/a.bin")
      const get = await s.request(worker, path, { ...init, method: "GET" })
      const head = await s.request(worker, path, { ...init, method: "HEAD" })
      const label = `${status} ${JSON.stringify(init)}`
      assert.equal(head.calls.length, 1, label)
      assert.equal(head.calls[0].method, "GET", label)
      assert.equal(head.calls[0].url.pathname + head.calls[0].url.search, path, label)
      assert.equal(head.calls[0].headers.get("range"), init.headers?.Range ?? null, label)
      assert.deepEqual(head.calls[0].cf, get.calls[0].cf, label)
      assert.equal(get.calls[0].method, "GET", label)
      assert.equal(head.response.status, status, label)
      assert.equal(get.response.status, status, label)
      assert.deepEqual([...head.response.headers], [...get.response.headers], label)
      assert.equal(head.body.length, 0, label)
      s.restore()
    }
  })

  test("private requests forward only the allowlisted headers, values unchanged", async () => {
    const s = scenario("s3")
    const allowed = {
      Range: "bytes=0-9",
      "If-None-Match": '"abc"',
      "If-Modified-Since": "Wed, 21 Oct 2015 07:28:00 GMT",
      "If-Range": '"abc"',
      "Accept-Encoding": "gzip",
      Origin: "https://app.example.com",
    }
    const denied = {
      Cookie: "session=1",
      Authorization: "Bearer t",
      Referer: "https://app.example.com/page",
      "User-Agent": "test-agent",
      "cf-connecting-ip": "203.0.113.9",
      "X-Custom": "1",
    }
    const { response, body, calls } = await s.request(worker, s.privatePath("/private/a.bin"), {
      headers: { ...allowed, ...denied },
    })
    assert.equal(calls.length, 1)
    for (const [name, value] of Object.entries(allowed)) assert.equal(calls[0].headers.get(name), value, name)
    for (const name of Object.keys(denied)) assert.equal(calls[0].headers.get(name), null, name)
    assert.equal(response.status, 206)
    assert.deepEqual(body, CONTENT.slice(0, 10))
  })

  test("bucket errors keep the security headers", async () => {
    for (const status of [403, 404, 500]) {
      const s = scenario("s3", { bucketStatus: status })
      for (const path of ["/public/a.bin", s.privatePath("/private/a.bin")]) {
        const { response } = await s.request(worker, path)
        assert.equal(response.status, status)
        assert.equal(response.headers.get("Content-Security-Policy"), CSP, `${status} ${path}`)
        assert.equal(response.headers.get("Cross-Origin-Resource-Policy"), "cross-origin", `${status} ${path}`)
        assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff", `${status} ${path}`)
      }
      s.restore()
    }
  })

  test("private bucket errors keep their status, no-store, and a non-positive edge TTL", async () => {
    const s = scenario("s3", { bucketStatus: 403 })
    const { response, storedAtEdge } = await s.request(worker, s.privatePath("/private/a.bin"))
    assert.equal(response.status, 403)
    assert.equal(response.headers.get("Cache-Control"), "no-store")
    assert.ok(!storedAtEdge)
  })

  test("public 403 and 5xx from the bucket are no-store and not edge cached", async () => {
    for (const status of [403, 500]) {
      const s = scenario("s3", { bucketStatus: status })
      const { response, storedAtEdge } = await s.request(worker, "/public/a.bin")
      assert.equal(response.status, status)
      assert.equal(response.headers.get("Cache-Control"), "no-store")
      assert.ok(!storedAtEdge)
      s.restore()
    }
  })
})

describe("r2 driver", () => {
  const sign = (path, exp, key = SIGNING_KEY) => createHmac("sha256", key).update(`${path}\n${exp}`).digest("hex")
  const now = () => Math.floor(Date.now() / 1000)

  test("missing token is 403, no-store, bucket untouched", async () => {
    const s = scenario("r2")
    const { response, calls } = await s.request(worker, "/private/a.bin")
    assert.equal(response.status, 403)
    assert.equal(response.headers.get("Cache-Control"), "no-store")
    assert.equal(calls.length, 0)
  })

  test("tampered, wrong-key, wrong-path, and expired tokens are 403 with no bucket read", async () => {
    const s = scenario("r2")
    const exp = now() + 3600
    const pastExp = now() - 10
    const goodSig = sign("/private/a.bin", exp)
    const bad = [
      `/private/a.bin?exp=${exp}&sig=${goodSig.slice(0, -1)}${goodSig.endsWith("0") ? "1" : "0"}`,
      `/private/a.bin?exp=${exp + 1}&sig=${goodSig}`,
      `/private/a.bin?exp=${exp}&sig=${sign("/private/a.bin", exp, "other-key")}`,
      `/private/a.bin?exp=${exp}&sig=${sign("/private/b.bin", exp)}`,
      `/private/a.bin?exp=${exp}&sig=${goodSig.toUpperCase()}`,
      `/private/a.bin?exp=${exp}&sig=`,
      `/private/a.bin?exp=${exp}`,
      `/private/a.bin?sig=${goodSig}`,
      `/private/a.bin?exp=abc&sig=${goodSig}`,
      `/private/a.bin?exp=${pastExp}&sig=${sign("/private/a.bin", pastExp)}`,
    ]
    for (const path of bad) {
      const { response, calls } = await s.request(worker, path)
      assert.equal(response.status, 403, path)
      assert.equal(response.headers.get("Cache-Control"), "no-store", path)
      assert.equal(calls.length, 0, path)
    }
    assert.equal(s.puts.length, 0)
  })

  test("valid token serves the object with private max-age equal to the time left", async () => {
    const s = scenario("r2")
    const exp = now() + 600
    const { response, body } = await s.request(worker, `/private/a.bin?exp=${exp}&sig=${sign("/private/a.bin", exp)}`)
    assert.equal(response.status, 200)
    assert.deepEqual(body, CONTENT)
    const left = Number(/^private, max-age=(\d+)$/.exec(response.headers.get("Cache-Control"))?.[1])
    assert.ok(left >= 598 && left <= 600, `max-age ${left}`)
  })

  test("valid token: repeat GET is served from the edge without reading the bucket", async () => {
    const s = scenario("r2")
    const path = s.privatePath("/private/a.bin")
    const first = await s.request(worker, path)
    assert.equal(first.calls.length, 1)
    const second = await s.request(worker, path)
    assert.equal(second.response.status, 200)
    assert.deepEqual(second.body, CONTENT)
    assert.equal(second.calls.length, 0)
    assert.equal(s.cacheHits, 1)
  })

  test("a cached private copy is not served for a tampered token", async () => {
    const s = scenario("r2")
    const path = s.privatePath("/private/a.bin")
    await s.request(worker, path)
    const tampered = s.privatePath("/private/a.bin", { tamper: true })
    const { response } = await s.request(worker, tampered)
    assert.equal(response.status, 403)
  })

  test("valid token with Range is served as 206 and not stored", async () => {
    const s = scenario("r2")
    const { response, body, storedAtEdge } = await s.request(worker, s.privatePath("/private/a.bin"), {
      headers: { Range: "bytes=0-99" },
    })
    assert.equal(response.status, 206)
    assert.deepEqual(body, CONTENT.slice(0, 100))
    assert.ok(!storedAtEdge)
  })

  test("valid token on a missing object is 404 and no-store", async () => {
    const s = scenario("r2")
    const { response, storedAtEdge } = await s.request(worker, s.privatePath("/private/nope.bin"))
    assert.equal(response.status, 404)
    assert.equal(response.headers.get("Cache-Control"), "no-store")
    assert.ok(!storedAtEdge)
  })

  test("public repeat GET is served from the edge without reading the bucket", async () => {
    const s = scenario("r2")
    await s.request(worker, "/public/a.bin")
    const second = await s.request(worker, "/public/a.bin?x=9")
    assert.equal(second.response.status, 200)
    assert.equal(second.calls.length, 0)
    assert.deepEqual(second.body, CONTENT)
  })

  test("range options reach the bucket: offset+length, open-ended, suffix", async () => {
    const s = scenario("r2")
    await s.request(worker, "/public/a.bin", { headers: { Range: "bytes=10-19" } })
    await s.request(worker, "/public/a.bin", { headers: { Range: "bytes=290-" } })
    const suffix = await s.request(worker, "/public/a.bin", { headers: { Range: "bytes=-10" } })
    assert.deepEqual(
      s.bucketCalls.map((c) => c.options?.range),
      [{ offset: 10, length: 10 }, { offset: 290 }, { suffix: 10 }],
    )
    assert.equal(suffix.response.status, 206)
    assert.deepEqual(suffix.body, CONTENT.slice(290))
    assert.equal(suffix.response.headers.get("Content-Range"), "bytes 290-299/300")
  })

  test("HEAD uses a bucket head, not a full read", async () => {
    const s = scenario("r2")
    const { calls, response } = await s.request(worker, "/public/a.bin", { method: "HEAD" })
    assert.equal(response.status, 200)
    assert.ok(calls.every((c) => c.op === "head"))
  })

  test("response carries ETag and Content-Length from the object", async () => {
    const s = scenario("r2")
    const { response } = await s.request(worker, "/public/a.bin")
    assert.equal(response.headers.get("ETag"), '"abc"')
    assert.equal(response.headers.get("Content-Length"), String(CONTENT.length))
    assert.ok(hex(CONTENT).length > 0)
  })
})
