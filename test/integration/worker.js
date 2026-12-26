import { readFile } from "node:fs/promises"
import { build } from "esbuild"
import { Miniflare, convertV4MiniflareOptions } from "miniflare"

const root = new URL("../../", import.meta.url)

async function compatibilityDate() {
  const config = await readFile(new URL("cloudflare.config.ts", root), "utf8")
  const date = /compatibilityDate: "([^"]+)"/.exec(config)?.[1]
  if (!date) throw new Error("compatibilityDate not found in cloudflare.config.ts")
  return date
}

async function bundle() {
  const result = await build({
    entryPoints: [new URL("src/index.js", root).pathname],
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
  })
  return result.outputFiles[0].text
}

/**
 * Runs the real Worker bundle in workerd. `env` holds the Worker's text bindings and secrets.
 * `r2Bucket` adds a local R2 simulator as `BUCKET`. Bucket calls go to plain HTTP, because the s3 driver
 * always calls `https://STORAGE_HOSTNAME` and the local S3 server has no TLS; the Host header and the
 * signature are unchanged.
 *
 * Resolves with `fetch(path, init?)` on the Worker, `r2()` for the R2 simulator, `logs` (`{ level, message }`
 * entries the Worker logged), and `stop()`.
 */
export async function startWorker({ env, r2Bucket = false }) {
  const logs = []
  const miniflare = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: await bundle(),
      compatibilityDate: await compatibilityDate(),
      bindings: env,
      r2Buckets: r2Bucket ? ["BUCKET"] : [],
      outboundService: (request) => {
        const url = new URL(request.url)
        url.protocol = "http:"
        return fetch(url, { method: request.method, headers: request.headers, redirect: "manual" })
      },
      handleStructuredLogs: ({ level, message }) => logs.push({ level, message }),
    }),
  )
  const base = await miniflare.ready

  return {
    logs,
    fetch: (path, init) => miniflare.dispatchFetch(new URL(path, base), init),
    r2: () => miniflare.getR2Bucket("BUCKET"),
    stop: () => miniflare.dispose(),
  }
}
