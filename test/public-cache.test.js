import assert from "node:assert/strict"
import { afterEach, test } from "node:test"
import worker from "../src/index.js"

const env = {
  STORAGE_DRIVER: "s3",
  STORAGE_HOSTNAME: "bucket.example.com",
  STORAGE_ACCESS_KEY_ID: "AKIADUMMY",
  STORAGE_SECRET_ACCESS_KEY: "dummy-secret",
  STORAGE_REGION: "us-west-000",
  PUBLIC_PATH_PREFIX: "public",
  PUBLIC_CACHE_TTL: "86400",
}

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

function stubUpstream(status = 200) {
  const calls = []
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.url)
    calls.push({ url, cf: init?.cf ?? {} })
    return new Response(status === 200 ? "ok" : "<Error/>", { status })
  }
  return calls
}

function edgeTtlFor(cf, status) {
  for (const [range, ttl] of Object.entries(cf.cacheTtlByStatus ?? {})) {
    const [low, high = low] = range.split("-").map(Number)
    if (status >= low && status <= high) return ttl
  }
  return cf.cacheTtl
}

const get = (path) => worker.fetch(new Request(`https://cdn.example.com${path}`), env)

test("public files ignore the query string upstream", async () => {
  const calls = stubUpstream()
  await get("/public/costumes/a.jpg?x=1")
  await get("/public/costumes/a.jpg?x=2")
  await get("/public/costumes/a.jpg")
  const upstream = calls.map(({ url }) => `${url.origin}${url.pathname}${url.search}`)
  const expected = "https://bucket.example.com/public/costumes/a.jpg"
  assert.deepEqual(upstream, [expected, expected, expected])
})

test("passthrough keeps the signature query unchanged", async () => {
  const calls = stubUpstream()
  const date = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "")
  const query = `X-Amz-Date=${date}&X-Amz-Expires=7200&X-Amz-Signature=abc`
  await get(`/private/a.jpg?${query}`)
  assert.equal(calls[0].url.origin + calls[0].url.pathname, "https://bucket.example.com/private/a.jpg")
  assert.equal(calls[0].url.search, `?${query}`)
})

test("public 403 is not cached by browsers or the edge", async () => {
  const calls = stubUpstream(403)
  const response = await get("/public/costumes/a.jpg")
  assert.equal(response.status, 403)
  assert.equal(response.headers.get("Cache-Control"), "no-store")
  const ttl = edgeTtlFor(calls[0].cf, 403)
  assert.ok(ttl === undefined || ttl <= 0, `edge TTL for 403 is ${ttl}`)
})

test("public 200 keeps the long cache headers and a positive edge TTL", async () => {
  const calls = stubUpstream(200)
  const response = await get("/public/costumes/a.jpg")
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("Cache-Control"), "public, max-age=86400, immutable")
  assert.ok(edgeTtlFor(calls[0].cf, 200) > 0)
})

test("other methods get 405 without calling upstream", async () => {
  const calls = stubUpstream()
  const response = await worker.fetch(new Request("https://cdn.example.com/public/a.jpg", { method: "POST" }), env)
  assert.equal(response.status, 405)
  assert.equal(response.headers.get("Allow"), "GET, HEAD")
  assert.equal(calls.length, 0)
})

test("directory-like public paths get 404 without calling upstream", async () => {
  const calls = stubUpstream()
  const response = await get("/public/costumes/")
  assert.equal(response.status, 404)
  assert.equal(calls.length, 0)
})

test("public 404 is cached for 60 seconds at the edge, other errors are not", async () => {
  const calls = stubUpstream(404)
  const response = await get("/public/costumes/a.jpg")
  assert.equal(response.headers.get("Cache-Control"), "public, max-age=60")
  assert.equal(edgeTtlFor(calls[0].cf, 404), 60)
  for (const status of [403, 405, 416, 500, 503, 599]) {
    assert.ok(!(edgeTtlFor(calls[0].cf, status) > 0), `edge TTL for ${status}`)
  }
})

test("passthrough with a live signature is cached only until it expires", async () => {
  const calls = stubUpstream()
  const date = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "")
  const response = await get(`/private/a.jpg?X-Amz-Date=${date}&X-Amz-Expires=3600&X-Amz-Signature=abc`)
  assert.match(response.headers.get("Cache-Control"), /^private, max-age=\d+$/)
  const ttl = edgeTtlFor(calls[0].cf, 200)
  assert.ok(ttl > 0 && ttl <= 3600)
  assert.ok(!(edgeTtlFor(calls[0].cf, 403) > 0))
})
