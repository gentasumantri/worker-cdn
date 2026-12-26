import { createHmac } from "node:crypto"

export const HOST = "bucket.example.com"
export const BUCKET_NAME = "my-bucket"
export const SIGNING_KEY = "test-signing-key"
export const CONTENT = Uint8Array.from({ length: 300 }, (_, i) => i % 251)

export function edgeTtlFor(cf, status) {
  for (const [range, ttl] of Object.entries(cf?.cacheTtlByStatus ?? {})) {
    const [low, high = low] = range.split("-").map(Number)
    if (status >= low && status <= high) return ttl
  }
  return cf?.cacheTtl
}

const amzDate = (ms) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "")

/**
 * Builds one scenario for a driver. `objects` maps a bucket key (no leading slash) to bytes.
 * `bucketStatus` forces every bucket answer (s3 only) to that status.
 */
export function createScenario(
  driver,
  {
    pathStyle = false,
    objects = { "public/a.bin": CONTENT, "private/a.bin": CONTENT },
    bucketStatus,
    prefix = "public",
    ttl,
    cors,
    bucketHeaders = {},
  } = {},
) {
  const scenario = { driver, bucketCalls: [], puts: [], cacheHits: 0, waiting: [] }
  const env = { STORAGE_DRIVER: driver, PUBLIC_PATH_PREFIX: prefix }
  if (ttl !== undefined) env.PUBLIC_CACHE_TTL = String(ttl)
  if (cors !== undefined) env.CORS_ORIGINS = cors
  const realFetch = globalThis.fetch
  const hadCaches = Object.getOwnPropertyDescriptor(globalThis, "caches")
  const ctx = { waitUntil: (p) => scenario.waiting.push(p) }

  if (driver === "s3") {
    Object.assign(env, {
      STORAGE_HOSTNAME: HOST,
      STORAGE_REGION: "us-west-000",
      STORAGE_ACCESS_KEY_ID: "AKIADUMMY",
      STORAGE_SECRET_ACCESS_KEY: "dummy-secret",
      STORAGE_FORCE_PATH_STYLE: pathStyle ? "true" : "false",
    })
    if (pathStyle) env.STORAGE_BUCKET = BUCKET_NAME
    globalThis.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const headers = new Headers(request.headers)
      if (init?.headers) for (const [k, v] of new Headers(init.headers)) headers.set(k, v)
      const url = new URL(request.url)
      const call = { url, method: init?.method ?? request.method, headers, cf: init?.cf ?? {}, status: 200 }
      scenario.bucketCalls.push(call)
      const base = pathStyle ? `/${BUCKET_NAME}/` : "/"
      const key = url.pathname.startsWith(base) ? decodeURIComponent(url.pathname.slice(base.length)) : undefined
      const bytes = key === undefined ? undefined : objects[key]
      const respond = (status, body, extra = {}) => {
        call.status = status
        return new Response(body, { status, headers: extra })
      }
      if (bucketStatus) return respond(bucketStatus, "<Error/>", bucketHeaders)
      if (!bytes) return respond(404, "<Error/>", bucketHeaders)
      const common = {
        "Content-Type": "application/octet-stream",
        ETag: '"abc"',
        Expires: "Thu, 01 Jan 2099 00:00:00 GMT",
        "Cache-Control": "max-age=60",
        ...bucketHeaders,
      }
      const match = /^bytes=(\d+)-(\d*)$/.exec(headers.get("range") ?? "")
      if (match) {
        const start = Number(match[1])
        const end = match[2] === "" ? bytes.length - 1 : Number(match[2])
        const slice = bytes.slice(start, end + 1)
        return respond(206, slice, {
          ...common,
          "Content-Range": `bytes ${start}-${end}/${bytes.length}`,
          "Content-Length": String(slice.length),
        })
      }
      return respond(200, bytes, { ...common, "Content-Length": String(bytes.length) })
    }
  } else {
    env.SIGNING_KEY = SIGNING_KEY
    env.BUCKET = {
      get: async (key, options) => {
        scenario.bucketCalls.push({ op: "get", key, options })
        return makeObject(objects[key], options?.range)
      },
      head: async (key) => {
        scenario.bucketCalls.push({ op: "head", key })
        return makeObject(objects[key], undefined, true)
      },
    }
    const store = new Map()
    scenario.store = store
    Object.defineProperty(globalThis, "caches", {
      configurable: true,
      value: {
        default: {
          match: async (key) => {
            const hit = store.get(String(key))
            if (hit) scenario.cacheHits++
            return hit?.clone()
          },
          put: async (key, response) => {
            const copy = new Response(await response.arrayBuffer(), response)
            scenario.puts.push({ key: String(key), response: copy.clone() })
            store.set(String(key), copy)
          },
        },
      },
    })
  }

  scenario.env = env
  scenario.restore = () => {
    globalThis.fetch = realFetch
    if (driver === "r2") {
      if (hadCaches) Object.defineProperty(globalThis, "caches", hadCaches)
      else delete globalThis.caches
    }
  }

  scenario.request = async (worker, path, init = {}) => {
    const before = scenario.bucketCalls.length
    const putsBefore = scenario.puts.length
    const response = await worker.fetch(new Request(`https://cdn.example.com${path}`, init), env, ctx)
    const body = new Uint8Array(await response.arrayBuffer())
    await Promise.all(scenario.waiting.splice(0))
    const calls = scenario.bucketCalls.slice(before)
    return { response, body, calls, storedAtEdge: edgeStored(scenario, calls, putsBefore) }
  }

  scenario.privatePath = (path, { expiresIn = 3600, tamper = false, unsigned = false } = {}) => {
    if (unsigned) return path
    const now = Date.now()
    if (driver === "s3") {
      return `${path}?X-Amz-Date=${amzDate(now - (expiresIn < 0 ? 7200_000 : 0))}&X-Amz-Expires=${expiresIn < 0 ? 60 : expiresIn}&X-Amz-Signature=abc`
    }
    const exp = Math.floor(now / 1000) + expiresIn
    let sig = createHmac("sha256", SIGNING_KEY).update(`${path}\n${exp}`).digest("hex")
    if (tamper) sig = (sig[0] === "0" ? "1" : "0") + sig.slice(1)
    return `${path}?exp=${exp}&sig=${sig}`
  }

  return scenario
}

function edgeStored(scenario, calls, putsBefore) {
  if (scenario.driver === "s3") return calls.some((c) => edgeTtlFor(c.cf, c.status) > 0)
  return scenario.puts.length > putsBefore
}

function makeObject(bytes, range, headOnly = false) {
  if (!bytes) return null
  let start = 0
  let length = bytes.length
  if (range) {
    if (range.suffix !== undefined) {
      start = Math.max(0, bytes.length - range.suffix)
    } else {
      start = range.offset
      length = range.length ?? bytes.length - start
    }
    if (start >= bytes.length) throw new Error("get: The requested range is not satisfiable (10039)")
    length = Math.min(length, bytes.length - start)
  }
  return {
    body: headOnly ? null : new Blob([bytes.slice(start, start + length)]).stream(),
    size: bytes.length,
    httpEtag: '"abc"',
    range: range ? { offset: start, length } : undefined,
    writeHttpMetadata(headers) {
      headers.set("Content-Type", "application/octet-stream")
      headers.set("Cache-Control", "max-age=60")
      headers.set("Expires", "Thu, 01 Jan 2099 00:00:00 GMT")
    },
  }
}
