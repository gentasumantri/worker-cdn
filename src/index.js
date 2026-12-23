import { AwsClient } from "aws4fetch"
import { signedTtl } from "./signed-ttl.js"

const ALLOWED_METHODS = new Set(["GET", "HEAD"])

function isFilePath(pathname) {
  return pathname.length > 1 && !pathname.endsWith("/")
}

export default {
  async fetch(request, env) {
    if (!ALLOWED_METHODS.has(request.method)) {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "GET, HEAD" },
      })
    }

    const url = new URL(request.url)

    // PUBLIC_PATH_PREFIX selects what gets edge-signed and cached:
    //   "<prefix>" : only /<prefix>/* is public, rest goes to passthrough
    //   "*"        : every path is public (no passthrough)
    //   unset      : nothing is public (every path goes to passthrough)
    const publicPrefix = env.PUBLIC_PATH_PREFIX
    const isPublic = publicPrefix === "*" || (publicPrefix && url.pathname.startsWith(`/${publicPrefix}/`))

    if (isPublic) {
      if (!isFilePath(url.pathname)) {
        return new Response("Not Found", { status: 404 })
      }
      // The query is dropped so `?x=1`, `?x=2` and the bare path share one cached copy.
      return servePublic(`https://${env.STORAGE_HOSTNAME}${url.pathname}`, env)
    }

    const upstreamUrl = `https://${env.STORAGE_HOSTNAME}${url.pathname}${url.search}`

    // A cached copy must never outlive its signature, otherwise expired links keep working at the edge
    // whatever Cache-Control the bucket sends. Unsigned, expired, and error responses are never cached.
    const ttl = signedTtl(url.searchParams, Date.now())

    // fetch() auto-rewrites Host to env.STORAGE_HOSTNAME so SigV4 signatures verify.
    const passthrough = await fetch(upstreamUrl, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      cf: {
        cacheEverything: ttl > 0,
        cacheTtlByStatus: ttl > 0 ? { "200-299": ttl, "300-599": -1 } : { "100-599": -1 },
      },
    })
    const cacheControl = ttl > 0 && passthrough.ok ? `private, max-age=${ttl}` : "no-store"
    return withSecurityHeaders(passthrough, cacheControl)
  },
}

function withSecurityHeaders(response, cacheControl) {
  const headers = new Headers(response.headers)
  headers.set("Cache-Control", cacheControl)
  headers.delete("Expires")
  headers.set("X-Content-Type-Options", "nosniff")
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

async function servePublic(upstreamUrl, env) {
  const aws = new AwsClient({
    accessKeyId: env.STORAGE_ACCESS_KEY_ID,
    secretAccessKey: env.STORAGE_SECRET_ACCESS_KEY,
    service: "s3",
    region: env.STORAGE_REGION,
  })
  const signed = await aws.sign(upstreamUrl, { method: "GET" })

  const ttl = Number(env.PUBLIC_CACHE_TTL ?? 86400)
  const response = await fetch(signed, {
    cf: { cacheTtl: ttl, cacheEverything: true },
  })

  // Force consistent edge caching regardless of upstream Cache-Control.
  const headers = new Headers(response.headers)
  headers.set("Cache-Control", `public, max-age=${ttl}, immutable`)
  headers.set("X-Content-Type-Options", "nosniff")
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}
