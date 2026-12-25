/**
 * Reads from an R2 bucket through the `BUCKET` binding. Private files need an app-issued HMAC token
 * (`?exp=<unix>&sig=<hex>` over `<path>\n<exp>` with `SIGNING_KEY`), checked here because R2 presigned
 * URLs do not work on custom domains.
 */
export function createR2Driver(env, ctx) {
  return {
    privateTtl(searchParams, nowMs) {
      const exp = Number(searchParams.get("exp"))
      if (!searchParams.has("sig") || !Number.isInteger(exp)) return 0
      return Math.max(0, exp - Math.floor(nowMs / 1000))
    },

    readPublic(request, url, ttl, notFoundTtl) {
      return withEdgeCache(
        ctx,
        request,
        `${url.origin}${url.pathname}`,
        ttl,
        () => readObject(env.BUCKET, request, url.pathname),
        notFoundTtl,
      )
    },

    async readPrivate(request, url, ttl) {
      if (ttl <= 0 || !(await hasValidToken(env.SIGNING_KEY, url))) {
        return new Response("Forbidden", { status: 403 })
      }
      return withEdgeCache(ctx, request, url.toString(), ttl, () => readObject(env.BUCKET, request, url.pathname))
    },
  }
}

// Range and HEAD requests skip the cache so a 206 or an empty body is never stored as the full object.
async function withEdgeCache(ctx, request, cacheKey, ttl, read, notFoundTtl = 0) {
  const cacheable = request.method === "GET" && !request.headers.has("Range")
  if (cacheable) {
    const hit = await caches.default.match(cacheKey)
    if (hit) return hit
  }

  const response = await read()
  const storeTtl = response.status === 200 ? ttl : response.status === 404 ? notFoundTtl : 0
  if (cacheable && storeTtl > 0) {
    const copy = new Response(response.clone().body, response)
    copy.headers.set("Cache-Control", `max-age=${storeTtl}`)
    ctx.waitUntil(caches.default.put(cacheKey, copy))
  }
  return response
}

async function readObject(bucket, request, pathname) {
  let key
  try {
    key = decodeURIComponent(pathname.slice(1))
  } catch {
    return new Response("Not Found", { status: 404 })
  }

  const range = request.method === "HEAD" ? undefined : parseRange(request.headers.get("Range"))
  let obj
  try {
    obj = request.method === "HEAD" ? await bucket.head(key) : await bucket.get(key, range ? { range } : undefined)
  } catch (error) {
    return bucketError(error, pathname)
  }
  if (!obj) return new Response("Not Found", { status: 404 })
  return buildResponse(obj, request.method === "HEAD" ? null : obj.body, range)
}

// R2 reports an unsatisfiable range only through this code at the end of the error message.
const RANGE_NOT_SATISFIABLE = /\(10039\)$/

function bucketError(error, pathname) {
  const message = String(error?.message ?? error)
  if (RANGE_NOT_SATISFIABLE.test(message)) {
    return new Response("Range Not Satisfiable", { status: 416 })
  }
  console.error("bucket error", {
    status: 502,
    path: pathname,
    code: /\((\d+)\)$/.exec(message)?.[1],
    message,
  })
  return new Response("Bad Gateway", { status: 502 })
}

function buildResponse(obj, body, range) {
  const headers = new Headers()
  obj.writeHttpMetadata(headers)
  headers.set("ETag", obj.httpEtag)
  headers.set("Accept-Ranges", "bytes")

  if (range && body && obj.range) {
    const start = obj.range.offset ?? Math.max(0, obj.size - obj.range.suffix)
    const length = obj.range.length ?? obj.size - start
    headers.set("Content-Range", `bytes ${start}-${start + length - 1}/${obj.size}`)
    headers.set("Content-Length", String(length))
    return new Response(body, { status: 206, headers })
  }

  headers.set("Content-Length", String(obj.size))
  return new Response(body, { status: 200, headers })
}

function parseRange(header) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? "")
  if (!match) return undefined
  const start = match[1] === "" ? undefined : Number(match[1])
  const end = match[2] === "" ? undefined : Number(match[2])
  if (start !== undefined && end !== undefined)
    return end >= start ? { offset: start, length: end - start + 1 } : undefined
  if (start !== undefined) return { offset: start }
  if (end !== undefined) return { suffix: end }
  return undefined
}

async function hasValidToken(signingKey, url) {
  const sig = url.searchParams.get("sig") ?? ""
  const expected = await hmacHex(signingKey, `${url.pathname}\n${url.searchParams.get("exp")}`)
  return timingSafeEqual(sig, expected)
}

async function hmacHex(secret, message) {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ])
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message))
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}
