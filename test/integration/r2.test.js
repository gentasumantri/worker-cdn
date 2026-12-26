import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { after, before, describe, test } from "node:test"
import { startWorker } from "./worker.js"

const SIGNING_KEY = "integration-signing-key"
const BODY = Uint8Array.from({ length: 300 }, (_, i) => i % 251)
const bytes = async (response) => new Uint8Array(await response.arrayBuffer())

function signedPath(path, { expiresIn = 900, tamper = false } = {}) {
  const exp = Math.floor(Date.now() / 1000) + expiresIn
  let sig = createHmac("sha256", SIGNING_KEY).update(`${path}\n${exp}`).digest("hex")
  if (tamper) sig = (sig[0] === "0" ? "1" : "0") + sig.slice(1)
  return `${path}?exp=${exp}&sig=${sig}`
}

describe("r2 driver against the local R2 simulator", () => {
  let worker

  before(async () => {
    worker = await startWorker({
      env: { STORAGE_DRIVER: "r2", PUBLIC_PATH_PREFIX: "public", SIGNING_KEY, CORS_ORIGINS: "https://app.example.com" },
      r2Bucket: true,
    })
    try {
      const bucket = await worker.r2()
      await bucket.put("public/a.bin", BODY, { httpMetadata: { contentType: "image/png" } })
      await bucket.put("private/a.bin", BODY, { httpMetadata: { contentType: "image/png" } })
    } catch (error) {
      await worker.stop()
      throw error
    }
  })

  after(() => worker?.stop())

  test("public file: 200, Range 206, missing 404, unsatisfiable range 416", async () => {
    const ok = await worker.fetch("/public/a.bin")
    assert.equal(ok.status, 200)
    assert.deepEqual(await bytes(ok), BODY)
    assert.equal(ok.headers.get("content-type"), "image/png")
    assert.equal(ok.headers.get("cache-control"), "public, max-age=86400, immutable")
    assert.equal(ok.headers.get("x-content-type-options"), "nosniff")
    assert.equal(ok.headers.get("cross-origin-resource-policy"), "cross-origin")

    const range = await worker.fetch("/public/a.bin", { headers: { Range: "bytes=10-19" } })
    assert.equal(range.status, 206)
    assert.deepEqual(await bytes(range), BODY.slice(10, 20))
    assert.equal(range.headers.get("content-range"), "bytes 10-19/300")

    const bad = await worker.fetch("/public/a.bin", { headers: { Range: "bytes=1000-2000" } })
    await bad.arrayBuffer()
    assert.equal(bad.status, 416)
    assert.equal(bad.headers.get("cache-control"), "no-store")

    const missing = await worker.fetch("/public/missing.bin")
    await missing.arrayBuffer()
    assert.equal(missing.status, 404)
    assert.equal(missing.headers.get("cache-control"), "public, max-age=60")
    assert.equal(worker.logs.filter((log) => log.message.includes("bucket error")).length, 0)
  })

  test("private: signed link 200, tampered, expired and unsigned 403", async () => {
    const ok = await worker.fetch(signedPath("/private/a.bin"))
    assert.equal(ok.status, 200)
    assert.deepEqual(await bytes(ok), BODY)
    assert.match(ok.headers.get("cache-control"), /^private, max-age=\d+$/)

    for (const path of [
      signedPath("/private/a.bin", { tamper: true }),
      signedPath("/private/a.bin", { expiresIn: -60 }),
      "/private/a.bin",
    ]) {
      const response = await worker.fetch(path)
      await response.arrayBuffer()
      assert.equal(response.status, 403, path)
      assert.equal(response.headers.get("cache-control"), "no-store")
    }
  })

  test("cross-origin Range from a listed origin is readable, an unlisted origin gets no allow header", async () => {
    for (const target of ["/public/a.bin", signedPath("/private/a.bin")]) {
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
