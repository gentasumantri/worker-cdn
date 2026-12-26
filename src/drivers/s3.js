import { AwsClient } from "aws4fetch"
import { signedTtl } from "../signed-ttl.js"

function edgeCache(ttl, notFoundTtl = -1) {
  return ttl > 0
    ? {
        cacheEverything: true,
        cacheTtlByStatus: { "200-299": ttl, "300-403": -1, 404: notFoundTtl, "405-599": -1 },
      }
    : { cacheTtlByStatus: { "100-599": -1 } }
}

const LOGGED_STATUSES = new Set([403, 429])
// Origin is not forwarded: the Worker answers CORS itself, and a bucket CORS answer would vary per Origin.
const FORWARDED_HEADERS = ["Range", "If-None-Match", "If-Modified-Since", "If-Range", "Accept-Encoding"]

function forwardedHeaders(source) {
  const headers = new Headers()
  for (const name of FORWARDED_HEADERS) {
    const value = source.get(name)
    if (value !== null) headers.set(name, value)
  }
  return headers
}

const HEADERS_TIMEOUT_MS = 10_000

function logBucketError(status, path, code, message) {
  console.error("bucket error", { status, path, code, message })
}

// The timer stops once headers arrive, so a large file that streams slowly is never cut off.
async function fetchWithHeadersTimeout(input, init) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), HEADERS_TIMEOUT_MS)
  try {
    return await fetch(input, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

// Logs the bucket's error code (e.g. a Backblaze cap) without the request URL, which may carry a signature.
async function fetchBucket(input, init, pathname) {
  let response
  try {
    response = await fetchWithHeadersTimeout(input, init)
  } catch (error) {
    if (error?.name === "AbortError") {
      logBucketError(504, pathname, "Timeout", `No response headers within ${HEADERS_TIMEOUT_MS} ms`)
      return new Response("Gateway Timeout", { status: 504 })
    }
    // A fetch error message can quote the full URL, signature included.
    const message = String(error?.message ?? error).replace(/\?\S*/g, "")
    logBucketError(502, pathname, error?.name, message)
    return new Response("Bad Gateway", { status: 502 })
  }
  if (LOGGED_STATUSES.has(response.status) || response.status >= 500) {
    const body = await response
      .clone()
      .text()
      .catch(() => "")
    const field = (name) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(body)?.[1]
    logBucketError(response.status, pathname, field("Code"), field("Message"))
  }
  return response
}

/**
 * Reads from any S3-compatible bucket. Public files are signed at the edge with the Worker's read-only key.
 * Private files are app-presigned URLs forwarded as-is, so the bucket validates the signature.
 */
export function createS3Driver(env) {
  const origin =
    env.STORAGE_FORCE_PATH_STYLE === "true"
      ? `https://${env.STORAGE_HOSTNAME}/${env.STORAGE_BUCKET}`
      : `https://${env.STORAGE_HOSTNAME}`

  return {
    privateTtl: signedTtl,

    async readPublic(request, url, ttl, notFoundTtl) {
      const aws = new AwsClient({
        accessKeyId: env.STORAGE_ACCESS_KEY_ID,
        secretAccessKey: env.STORAGE_SECRET_ACCESS_KEY,
        service: "s3",
        region: env.STORAGE_REGION,
      })
      // Always a GET without the query, so every variant shares one cached copy. HEAD bodies are dropped later.
      const signed = await aws.sign(`${origin}${url.pathname}`, { method: "GET" })
      // Range stays out of the signature: on a cache miss the edge may fetch the whole object without it.
      const headers = new Headers(signed.headers)
      const range = request.headers.get("Range")
      if (range) headers.set("Range", range)
      return fetchBucket(new Request(signed, { headers }), { cf: edgeCache(ttl, notFoundTtl) }, url.pathname)
    },

    readPrivate(request, url, ttl) {
      // The bucket would reject these anyway, but only after a billed call. A forged signature with a live date
      // still reaches the bucket: the Worker cannot verify SigV4 without the app's secret.
      if (ttl <= 0 || !url.searchParams.get("X-Amz-Signature")) {
        return new Response("Forbidden", { status: 403 })
      }
      // fetch() rewrites Host to the bucket host, so the app's SigV4 signature still verifies. A presigned
      // URL is valid for one method only, and apps sign GET, so a HEAD is sent as GET and its body dropped later.
      return fetchBucket(
        `${origin}${url.pathname}${url.search}`,
        { method: "GET", headers: forwardedHeaders(request.headers), cf: edgeCache(ttl) },
        url.pathname,
      )
    },
  }
}
