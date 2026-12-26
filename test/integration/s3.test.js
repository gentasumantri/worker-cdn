import assert from "node:assert/strict"
import { after, before, describe, test } from "node:test"
import { startStorage } from "./storage.js"
import { startWorker } from "./worker.js"

const BODY = Uint8Array.from({ length: 300 }, (_, i) => i % 251)
const bytes = async (response) => new Uint8Array(await response.arrayBuffer())

describe("s3 driver against Garage", () => {
  let storage
  let worker
  const cdnPath = (url) => `${url.pathname.slice(storage.bucket.length + 1)}${url.search}`

  before(async () => {
    storage = await startStorage()
    try {
      await storage.put("public/a.bin", BODY, { "Content-Type": "image/png" })
      await storage.put("private/a.bin", BODY, { "Content-Type": "image/png" })
      worker = await startWorker({
        env: {
          STORAGE_DRIVER: "s3",
          STORAGE_HOSTNAME: storage.host,
          STORAGE_REGION: storage.region,
          STORAGE_ACCESS_KEY_ID: storage.accessKeyId,
          STORAGE_SECRET_ACCESS_KEY: storage.secretAccessKey,
          STORAGE_FORCE_PATH_STYLE: "true",
          STORAGE_BUCKET: storage.bucket,
          PUBLIC_PATH_PREFIX: "public",
          CORS_ORIGINS: "https://app.example.com",
        },
      })
    } catch (error) {
      await storage.stop()
      throw error
    }
  })

  after(async () => {
    await worker?.stop()
    await storage?.stop()
  })

  test("public file: 200, body, type, cache header, security headers", async () => {
    const response = await worker.fetch("/public/a.bin")
    assert.equal(response.status, 200)
    assert.deepEqual(await bytes(response), BODY)
    assert.equal(response.headers.get("content-type"), "image/png")
    assert.equal(response.headers.get("cache-control"), "public, max-age=86400, immutable")
    assert.equal(response.headers.get("x-content-type-options"), "nosniff")
    assert.equal(
      response.headers.get("content-security-policy"),
      "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    )
    assert.equal(response.headers.get("cross-origin-resource-policy"), "cross-origin")
  })

  test("public Range: 206 with the right bytes, and the real answer to an unsatisfiable range", async () => {
    const response = await worker.fetch("/public/a.bin", { headers: { Range: "bytes=10-19" } })
    assert.equal(response.status, 206)
    assert.deepEqual(await bytes(response), BODY.slice(10, 20))
    assert.equal(response.headers.get("content-range"), "bytes 10-19/300")

    const bad = await worker.fetch("/public/a.bin", { headers: { Range: "bytes=1000-2000" } })
    await bad.arrayBuffer()
    assert.equal(bad.status, 416)
    assert.equal(bad.headers.get("cache-control"), "no-store")
  })

  test("public missing file: 404 cached for 60 seconds", async () => {
    const response = await worker.fetch("/public/missing.bin")
    await response.arrayBuffer()
    assert.equal(response.status, 404)
    assert.equal(response.headers.get("cache-control"), "public, max-age=60")
  })

  test("private presigned GET, HEAD and Range", async () => {
    const path = cdnPath(await storage.presign("private/a.bin"))

    const get = await worker.fetch(path)
    assert.equal(get.status, 200)
    assert.deepEqual(await bytes(get), BODY)
    assert.match(get.headers.get("cache-control"), /^private, max-age=\d+$/)
    assert.equal(get.headers.get("x-content-type-options"), "nosniff")

    const head = await worker.fetch(path, { method: "HEAD" })
    assert.equal(head.status, 200)
    assert.equal((await bytes(head)).length, 0)
    assert.equal(head.headers.get("content-length"), "300")

    const range = await worker.fetch(path, { headers: { Range: "bytes=5-9" } })
    assert.equal(range.status, 206)
    assert.deepEqual(await bytes(range), BODY.slice(5, 10))
  })

  test("private tampered signature: 403 from the bucket, not cached, logged without secrets", async () => {
    const url = await storage.presign("private/a.bin")
    const signature = url.searchParams.get("X-Amz-Signature")
    url.searchParams.set("X-Amz-Signature", (signature[0] === "0" ? "1" : "0") + signature.slice(1))
    const before = worker.logs.length

    const response = await worker.fetch(cdnPath(url))
    await response.arrayBuffer()
    assert.equal(response.status, 403)
    assert.equal(response.headers.get("cache-control"), "no-store")

    const entries = worker.logs.slice(before).filter((log) => log.message.includes("bucket error"))
    assert.equal(entries.length, 1)
    assert.ok(!entries[0].message.includes(signature.slice(1)))
    assert.ok(!entries[0].message.includes("X-Amz"))
  })

  test("private expired and unsigned links: 403 without a bucket call", async () => {
    const expired = await storage.presign("private/a.bin", {
      expiresIn: 60,
      signedAt: new Date(Date.now() - 2 * 3600_000),
    })
    const before = worker.logs.length
    for (const path of [cdnPath(expired), "/private/a.bin"]) {
      const response = await worker.fetch(path)
      await response.arrayBuffer()
      assert.equal(response.status, 403)
      assert.equal(response.headers.get("cache-control"), "no-store")
    }
    assert.equal(worker.logs.length, before)
  })

  test("cross-origin Range from a listed origin is readable, an unlisted origin gets no allow header", async () => {
    const path = cdnPath(await storage.presign("private/a.bin"))
    for (const target of ["/public/a.bin", path]) {
      const allowed = await worker.fetch(target, {
        headers: { Range: "bytes=10-19", Origin: "https://app.example.com" },
      })
      assert.equal(allowed.status, 206, target)
      assert.deepEqual(await bytes(allowed), BODY.slice(10, 20))
      assert.equal(allowed.headers.get("access-control-allow-origin"), "https://app.example.com", target)
      assert.match(allowed.headers.get("access-control-expose-headers"), /Content-Range/, target)
      assert.equal(allowed.headers.get("content-range"), "bytes 10-19/300", target)

      const denied = await worker.fetch(target, {
        headers: { Range: "bytes=10-19", Origin: "https://evil.example.com" },
      })
      await denied.arrayBuffer()
      assert.equal(denied.headers.get("access-control-allow-origin"), null, target)
    }
  })
})
