import assert from "node:assert/strict"
import { afterEach, test } from "node:test"
import worker from "../src/index.js"

const env = {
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
  const query = "X-Amz-Date=20261118T140000Z&X-Amz-Expires=7200&X-Amz-Signature=abc"
  await get(`/private/a.jpg?${query}`)
  assert.equal(calls[0].url.origin + calls[0].url.pathname, "https://bucket.example.com/private/a.jpg")
  assert.equal(calls[0].url.search, `?${query}`)
})
