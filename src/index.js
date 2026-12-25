import { createR2Driver } from "./drivers/r2.js"
import { createS3Driver } from "./drivers/s3.js"

const ALLOWED_METHODS = new Set(["GET", "HEAD"])
const DRIVERS = { s3: createS3Driver, r2: createR2Driver }
const NOT_FOUND_TTL = 60

function isFilePath(pathname) {
  return pathname.length > 1 && !pathname.endsWith("/")
}

// PUBLIC_PATH_PREFIX selects what is served without a signed link and cached for the full TTL:
//   "<prefix>" : only /<prefix>/* is public, the rest needs a signed link
//   "*"        : every path is public
//   unset      : nothing is public, every path needs a signed link
function isPublicPath(pathname, publicPrefix) {
  return publicPrefix === "*" || Boolean(publicPrefix && pathname.startsWith(`/${publicPrefix}/`))
}

export default {
  async fetch(request, env, ctx) {
    if (!ALLOWED_METHODS.has(request.method)) {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "GET, HEAD" },
      })
    }

    const createDriver = DRIVERS[env.STORAGE_DRIVER]
    if (!createDriver) {
      return new Response("Storage driver not configured", { status: 500 })
    }

    const url = new URL(request.url)
    if (!isFilePath(url.pathname)) {
      return new Response("Not Found", { status: 404 })
    }

    const driver = createDriver(env, ctx)

    if (isPublicPath(url.pathname, env.PUBLIC_PATH_PREFIX)) {
      const ttl = Number(env.PUBLIC_CACHE_TTL ?? 86400)
      // Public keys never change content, so a success is cached for the full TTL whatever the bucket
      // sends. A missing file is cached briefly so repeated misses do not each cost a bucket call.
      // Other errors (a bucket cap) are never cached, at the edge or in the browser.
      const response = await driver.readPublic(request, url, ttl, NOT_FOUND_TTL)
      return finalize(request, response, publicCacheControl(response, ttl))
    }

    // A cached copy must never outlive its signed link, otherwise expired links keep working from cache.
    // Unsigned, expired, and error responses are never cached.
    const ttl = driver.privateTtl(url.searchParams, Date.now())
    const response = await driver.readPrivate(request, url, ttl)
    return finalize(request, response, ttl > 0 && response.ok ? `private, max-age=${ttl}` : "no-store")
  },
}

function publicCacheControl(response, ttl) {
  if (response.ok) return `public, max-age=${ttl}, immutable`
  if (response.status === 404) return `public, max-age=${NOT_FOUND_TTL}`
  return "no-store"
}

function finalize(request, response, cacheControl) {
  const headers = new Headers(response.headers)
  headers.set("Cache-Control", cacheControl)
  headers.delete("Expires")
  headers.set("X-Content-Type-Options", "nosniff")
  // An uploaded HTML or SVG file opened on the CDN host must not run script. Inline styles stay allowed because
  // browsers style their own image and media viewers with them.
  headers.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox")
  headers.set("Cross-Origin-Resource-Policy", "cross-origin")
  return new Response(request.method === "HEAD" ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}
