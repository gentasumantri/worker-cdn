/**
 * A bucket of its own on a local S3 server (Garage) for one test process, so a run costs no Backblaze calls.
 * Uses the shared `garage-shared` container when the machine has one, and starts a throwaway server otherwise (CI).
 * The test key only gets access to buckets created here.
 */
import { execFile } from "node:child_process"
import { createServer } from "node:net"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { AwsClient } from "aws4fetch"

const exec = promisify(execFile)

const IMAGE = "dxflrs/garage:v2.6.0"
const SHARED_SERVER = "garage-shared"
const OWN_SERVER_PREFIX = "worker-cdn-test-s3-"
const BUCKET_PREFIX = "worker-cdn-test-"
const S3_PORT = 3900
const START_TIMEOUT_MS = 60_000
const CONFIG = fileURLToPath(new URL("garage.toml", import.meta.url))

export const REGION = "garage"
// Throwaway values for a local test server, not a secret.
export const ACCESS_KEY_ID = "GK000000000000000000000001"
export const SECRET_ACCESS_KEY = "1".repeat(64)

const docker = async (...args) => (await exec("docker", args)).stdout.trim()

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function ownerPid(name, prefix) {
  const pid = Number(name.slice(prefix.length))
  return name.startsWith(prefix) && Number.isInteger(pid) && pid > 0 ? pid : 0
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

async function retryUntil(work) {
  const deadline = Date.now() + START_TIMEOUT_MS
  for (;;) {
    try {
      return await work()
    } catch (error) {
      if (Date.now() > deadline) throw error
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
  }
}

async function sharedServerPort() {
  const state = await docker("inspect", "--format", "{{.State.Running}}", SHARED_SERVER).catch(() => "")
  if (state === "") return 0
  if (state !== "true") await docker("start", SHARED_SERVER)
  const port = Number((await docker("port", SHARED_SERVER, `${S3_PORT}/tcp`)).split("\n")[0].split(":").pop())
  if (!Number.isInteger(port) || port <= 0) throw new Error(`${SHARED_SERVER} does not publish port ${S3_PORT}`)
  return port
}

async function removeOrphanServers() {
  const names = await docker("ps", "-a", "--filter", `name=${OWN_SERVER_PREFIX}`, "--format", "{{.Names}}")
  for (const name of names.split("\n").filter(Boolean)) {
    if (!isAlive(ownerPid(name, OWN_SERVER_PREFIX))) await docker("rm", "-f", "-v", name)
  }
}

async function startOwnServer() {
  await removeOrphanServers()
  const name = `${OWN_SERVER_PREFIX}${process.pid}`
  const port = await freePort()
  await docker(
    "run",
    "--detach",
    "--rm",
    "--name",
    name,
    "--publish",
    `127.0.0.1:${port}:${S3_PORT}`,
    "--volume",
    `${CONFIG}:/etc/garage.toml:ro`,
    "--env",
    `GARAGE_RPC_SECRET=${"0".repeat(64)}`,
    IMAGE,
    "/garage",
    "server",
    "--single-node",
  )
  return { name, port, remove: () => docker("rm", "-f", "-v", name).catch(() => {}) }
}

async function findServer() {
  const port = await sharedServerPort()
  if (port > 0) return { name: SHARED_SERVER, port, remove: async () => {} }
  return startOwnServer()
}

/**
 * Creates the bucket for this process. Resolves with its address, an S3 client signed with the test key,
 * `put(key, body, headers?)`, `presign(key, { method?, expiresIn? })`, and `stop()`, which deletes the bucket
 * and a server started here.
 */
export async function startStorage() {
  const server = await findServer()
  const garage = (...args) => docker("exec", server.name, "/garage", ...args)
  const host = `127.0.0.1:${server.port}`
  const endpoint = `http://${host}`
  const bucket = `${BUCKET_PREFIX}${process.pid}`
  const aws = new AwsClient({
    accessKeyId: ACCESS_KEY_ID,
    secretAccessKey: SECRET_ACCESS_KEY,
    service: "s3",
    region: REGION,
  })
  const objectUrl = (key, name = bucket) => `${endpoint}/${name}/${key}`

  async function deleteBucket(name) {
    const listing = await (await aws.fetch(`${endpoint}/${name}?list-type=2`)).text()
    for (const [, key] of listing.matchAll(/<Key>([^<]*)<\/Key>/g)) {
      await aws.fetch(objectUrl(key, name), { method: "DELETE" })
    }
    await garage("bucket", "delete", "--yes", name)
  }

  const storage = {
    bucket,
    host,
    endpoint,
    region: REGION,
    accessKeyId: ACCESS_KEY_ID,
    secretAccessKey: SECRET_ACCESS_KEY,

    async put(key, body, headers = {}) {
      const response = await aws.fetch(objectUrl(key), { method: "PUT", body, headers })
      if (!response.ok) throw new Error(`PUT ${key} failed: ${response.status} ${await response.text()}`)
    },

    /** A presigned URL on the bucket host, as an app would create it. `signedAt` (a Date) backdates it. */
    async presign(key, { method = "GET", expiresIn = 3600, signedAt } = {}) {
      const url = new URL(objectUrl(key))
      url.searchParams.set("X-Amz-Expires", String(expiresIn))
      const options = {
        signQuery: true,
        ...(signedAt && { datetime: signedAt.toISOString().replace(/[-:]|\.\d+/g, "") }),
      }
      const signed = await aws.sign(url, { method, aws: options })
      return new URL(signed.url)
    },

    async stop() {
      await deleteBucket(bucket).catch(() => {})
      await server.remove()
    },
  }

  try {
    await retryUntil(() => fetch(endpoint))
    const known = await garage("key", "info", ACCESS_KEY_ID).then(
      () => true,
      () => false,
    )
    if (!known) {
      await retryUntil(() =>
        garage("key", "import", "--yes", "-n", "worker-cdn-test", ACCESS_KEY_ID, SECRET_ACCESS_KEY),
      )
    }
    const listing = await garage("bucket", "list")
    for (const name of new Set(listing.match(new RegExp(`${BUCKET_PREFIX}\\d+`, "g")) ?? [])) {
      if (!isAlive(ownerPid(name, BUCKET_PREFIX))) await deleteBucket(name).catch(() => {})
    }
    await retryUntil(() => garage("bucket", "create", bucket))
    await garage("bucket", "allow", "--read", "--write", "--owner", bucket, "--key", ACCESS_KEY_ID)
    return storage
  } catch (error) {
    await storage.stop()
    throw error
  }
}
