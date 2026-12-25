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
      return fetch(new Request(signed, { headers }), { cf: edgeCache(ttl, notFoundTtl) })
    },

    readPrivate(request, url, ttl) {
      // The bucket would reject these anyway, but only after a billed call. A forged signature with a live date
      // still reaches the bucket: the Worker cannot verify SigV4 without the app's secret.
      if (ttl <= 0 || !url.searchParams.get("X-Amz-Signature")) {
        return new Response("Forbidden", { status: 403 })
      }
      // fetch() rewrites Host to the bucket host, so the app's SigV4 signature still verifies.
      return fetch(`${origin}${url.pathname}${url.search}`, {
        method: request.method,
        headers: request.headers,
        cf: edgeCache(ttl),
      })
    },
  }
}
