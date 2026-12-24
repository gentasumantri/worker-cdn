import { bindings, defineConfig } from "cf/config"

const fromBuildEnv = (name: string) => {
  const value = process.env[name]
  return value ? bindings.text(value) : undefined
}

function fail(message: string): never {
  throw new Error(`cloudflare.config.ts: ${message}`)
}

const driver = process.env.STORAGE_DRIVER
if (driver !== "s3" && driver !== "r2") {
  fail(`STORAGE_DRIVER must be "s3" or "r2", got ${JSON.stringify(driver ?? "")}`)
}

const forcePathStyle = process.env.STORAGE_FORCE_PATH_STYLE ?? "false"
if (forcePathStyle !== "true" && forcePathStyle !== "false") {
  fail(`STORAGE_FORCE_PATH_STYLE must be "true" or "false", got ${JSON.stringify(forcePathStyle)}`)
}

const bucket = process.env.STORAGE_BUCKET
const publicPrefix = process.env.PUBLIC_PATH_PREFIX
const hasPublicRoute = Boolean(publicPrefix)
const hasPrivateRoute = publicPrefix !== "*"

if (driver === "r2" && !bucket) fail("STORAGE_BUCKET is required when STORAGE_DRIVER=r2")
if (driver === "s3" && !process.env.STORAGE_HOSTNAME) fail("STORAGE_HOSTNAME is required when STORAGE_DRIVER=s3")
if (driver === "s3" && forcePathStyle === "true" && !bucket) {
  fail("STORAGE_BUCKET is required when STORAGE_FORCE_PATH_STYLE=true")
}

const s3Env = {
  STORAGE_HOSTNAME: fromBuildEnv("STORAGE_HOSTNAME"),
  STORAGE_REGION: fromBuildEnv("STORAGE_REGION"),
  STORAGE_ACCESS_KEY_ID: fromBuildEnv("STORAGE_ACCESS_KEY_ID"),
  STORAGE_FORCE_PATH_STYLE: bindings.text(forcePathStyle),
  STORAGE_BUCKET: forcePathStyle === "true" ? fromBuildEnv("STORAGE_BUCKET") : undefined,
  STORAGE_SECRET_ACCESS_KEY: hasPublicRoute ? bindings.secret() : undefined,
}

const r2Env = {
  BUCKET: bucket ? bindings.r2({ name: bucket }) : undefined,
  SIGNING_KEY: hasPrivateRoute ? bindings.secret() : undefined,
}

export default defineConfig({
  worker: {
    name: process.env.WORKER_NAME || "worker-cdn-s3",
    compatibilityDate: "2025-01-01",
    entrypoint: "src/index.js",
    workersDev: false,
    previewUrls: false,
    env: {
      STORAGE_DRIVER: bindings.text(driver),
      PUBLIC_PATH_PREFIX: fromBuildEnv("PUBLIC_PATH_PREFIX"),
      PUBLIC_CACHE_TTL: fromBuildEnv("PUBLIC_CACHE_TTL"),
      ...(driver === "s3" ? s3Env : r2Env),
    },
    observability: {
      enabled: false,
      headSamplingRate: 1,
      logs: {
        enabled: true,
        headSamplingRate: 1,
        persist: true,
        // Captures full request URLs, including signatures (SigV4 query or HMAC `sig`) on private paths.
        // Set to false if log access is broader than the link-replay window you accept.
        invocationLogs: true,
      },
      traces: {
        enabled: true,
        persist: true,
        headSamplingRate: 1,
      },
    },
  },
})
