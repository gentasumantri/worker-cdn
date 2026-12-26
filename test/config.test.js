import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { dirname, resolve } from "node:path"
import { describe, test } from "node:test"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")

function dryRun(env) {
  const result = spawnSync("npx", ["cf", "deploy", "--dry-run"], {
    cwd: root,
    encoding: "utf8",
    timeout: 120_000,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, CI: "1", ...env },
  })
  return { ok: result.status === 0, output: `${result.stdout}\n${result.stderr}` }
}

const s3 = { STORAGE_DRIVER: "s3", STORAGE_HOSTNAME: "s3.example.com", PUBLIC_PATH_PREFIX: "public" }
const r2 = { STORAGE_DRIVER: "r2", STORAGE_BUCKET: "my-cdn-bucket", PUBLIC_PATH_PREFIX: "public" }

describe("cloudflare.config.ts via cf deploy --dry-run", () => {
  const rejected = [
    ["missing STORAGE_DRIVER", {}, /STORAGE_DRIVER/],
    ["unknown STORAGE_DRIVER", { STORAGE_DRIVER: "gcs" }, /STORAGE_DRIVER/],
    ["r2 without STORAGE_BUCKET", { STORAGE_DRIVER: "r2" }, /STORAGE_BUCKET/],
    ["s3 without STORAGE_HOSTNAME", { STORAGE_DRIVER: "s3" }, /STORAGE_HOSTNAME/],
    ["path style without STORAGE_BUCKET", { ...s3, STORAGE_FORCE_PATH_STYLE: "true" }, /STORAGE_BUCKET/],
    ["invalid STORAGE_FORCE_PATH_STYLE", { ...s3, STORAGE_FORCE_PATH_STYLE: "yes" }, /STORAGE_FORCE_PATH_STYLE/],
    ["CORS_ORIGINS wildcard", { ...s3, CORS_ORIGINS: "*" }, /CORS_ORIGINS/],
    ["CORS_ORIGINS trailing slash", { ...s3, CORS_ORIGINS: "https://app.example.com/" }, /CORS_ORIGINS/],
    ["CORS_ORIGINS with a path", { ...s3, CORS_ORIGINS: "https://app.example.com/app" }, /CORS_ORIGINS/],
    ["CORS_ORIGINS non-http scheme", { ...s3, CORS_ORIGINS: "ftp://app.example.com" }, /CORS_ORIGINS/],
    ["CORS_ORIGINS one bad entry in a list", { ...s3, CORS_ORIGINS: "https://app.example.com, *" }, /CORS_ORIGINS/],
  ]
  for (const [name, env, message] of rejected) {
    test(`fails: ${name}`, () => {
      const { ok, output } = dryRun(env)
      assert.equal(ok, false)
      assert.match(output, message)
    })
  }

  const accepted = [
    ["s3 virtual-host", s3],
    ["s3 path style", { ...s3, STORAGE_FORCE_PATH_STYLE: "true", STORAGE_BUCKET: "my-bucket" }],
    ["s3 path style explicitly off", { ...s3, STORAGE_FORCE_PATH_STYLE: "false" }],
    ["s3 all public", { ...s3, PUBLIC_PATH_PREFIX: "*" }],
    [
      "CORS_ORIGINS list with spaces and a port",
      { ...s3, CORS_ORIGINS: "https://app.example.com , http://localhost:3333" },
    ],
    ["CORS_ORIGINS empty means unset", { ...r2, CORS_ORIGINS: "" }],
    ["r2", r2],
    ["r2 all public", { ...r2, PUBLIC_PATH_PREFIX: "*" }],
  ]
  for (const [name, env] of accepted) {
    test(`succeeds: ${name}`, () => {
      const { ok, output } = dryRun(env)
      assert.ok(ok, output.slice(-600))
    })
  }
})
