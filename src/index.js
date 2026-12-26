import { createR2Driver } from "./drivers/r2.js"
import { createS3Driver } from "./drivers/s3.js"

const ALLOWED_METHODS = new Set(["GET", "HEAD"])
const DRIVERS = { s3: createS3Driver, r2: createR2Driver }
const NOT_FOUND_TTL = 60
// Browsers cap a cached preflight at 2 hours (Chromium) or less, so a longer value buys nothing.
const PREFLIGHT_MAX_AGE = 7200
const CORS_REQUEST_HEADERS = "Range, If-None-Match, If-Modified-Since, If-Range"
const CORS_EXPOSED_HEADERS = "Accept-Ranges, Content-Range, Content-Disposition, ETag"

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
    const corsOrigin = allowedOrigin(request, env.CORS_ORIGINS)
    if (request.method === "OPTIONS" && corsOrigin && request.headers.has("Access-Control-Request-Method")) {
      return preflight(corsOrigin)
    }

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
      return finalize(request, new Response("Not Found", { status: 404 }), "no-store", env, corsOrigin)
    }

    const driver = createDriver(env, ctx)

    if (isPublicPath(url.pathname, env.PUBLIC_PATH_PREFIX)) {
      const ttl = Number(env.PUBLIC_CACHE_TTL ?? 86400)
      // Public keys never change content, so a success is cached for the full TTL whatever the bucket
      // sends. A missing file is cached briefly so repeated misses do not each cost a bucket call.
      // Other errors (a bucket cap) are never cached, at the edge or in the browser.
      const response = await driver.readPublic(request, url, ttl, NOT_FOUND_TTL)
      return finalize(request, response, publicCacheControl(response, ttl), env, corsOrigin)
    }

    // A cached copy must never outlive its signed link, otherwise expired links keep working from cache.
    // Unsigned, expired, and error responses are never cached.
    const ttl = driver.privateTtl(url.searchParams, Date.now())
    const response = await driver.readPrivate(request, url, ttl)
    const cacheControl = ttl > 0 && response.ok ? `private, max-age=${ttl}` : "no-store"
    return finalize(request, response, cacheControl, env, corsOrigin)
  },
}

function publicCacheControl(response, ttl) {
  if (response.ok) return `public, max-age=${ttl}, immutable`
  if (response.status === 404) return `public, max-age=${NOT_FOUND_TTL}`
  return "no-store"
}

function allowedOrigin(request, corsOrigins) {
  const origin = request.headers.get("Origin")
  if (!origin || !corsOrigins) return null
  return corsOrigins.split(",").some((entry) => entry.trim() === origin) ? origin : null
}

function preflight(origin) {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, HEAD",
      "Access-Control-Allow-Headers": CORS_REQUEST_HEADERS,
      "Access-Control-Max-Age": String(PREFLIGHT_MAX_AGE),
      Vary: "Origin",
    },
  })
}

// CORS headers are set here, after any cache, because the edge cache keeps one copy per URL whatever the Origin.
// Vary: Origin stops a browser from reusing a copy it fetched for an <img> (no CORS) in a fetch() that needs CORS.
function setCorsHeaders(headers, corsOrigins, origin) {
  for (const name of [...headers.keys()]) {
    if (name.startsWith("access-control-")) headers.delete(name)
  }
  if (!corsOrigins) return
  const vary = headers.get("Vary")
  if (!vary?.split(",").some((value) => value.trim().toLowerCase() === "origin")) {
    headers.set("Vary", vary ? `${vary}, Origin` : "Origin")
  }
  if (!origin) return
  headers.set("Access-Control-Allow-Origin", origin)
  headers.set("Access-Control-Expose-Headers", CORS_EXPOSED_HEADERS)
}

function finalize(request, response, cacheControl, env, corsOrigin) {
  const headers = new Headers(response.headers)
  setCorsHeaders(headers, env.CORS_ORIGINS, corsOrigin)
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
