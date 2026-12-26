# worker-cdn

[![CI](https://github.com/gentasumantri/worker-cdn/actions/workflows/ci.yml/badge.svg)](https://github.com/gentasumantri/worker-cdn/actions/workflows/ci.yml)

Cloudflare Worker that serves a private bucket as a CDN. Read-only: `GET` and `HEAD` only, no listing, no uploads.

Two storage drivers share one core and one test suite, so they behave the same:

- `s3`: any S3-compatible bucket (Backblaze B2, AWS S3, Wasabi, MinIO, and others), signed with SigV4.
- `r2`: Cloudflare R2 through a Worker binding.

## Behavior

Paths under `PUBLIC_PATH_PREFIX` are public. Everything else needs a signed link from your app.

| Path    | Cache                                                                                     |
| ------- | ----------------------------------------------------------------------------------------- |
| Public  | Query string ignored. Success cached for `PUBLIC_CACHE_TTL` (`public, immutable`).        |
| Public  | Missing file (404) cached for 60 seconds, so repeated misses do not each call the bucket. |
| Private | Success cached only until the link expires (`private`).                                   |
| Private | Unsigned or expired link: 403 from the Worker, `no-store`, the bucket is never called.    |
| Errors  | Any other error is never cached (`no-store`).                                             |
| Errors  | `s3` bucket sends no response headers within 10 seconds: 504. Connection fails: 502.      |

`PUBLIC_PATH_PREFIX=<prefix>` makes `/<prefix>/*` public, `*` makes every path public, unset makes nothing public. Both
drivers support `Range` and `HEAD`. Paths ending in `/` return 404.

Private links follow each platform's standard:

| Driver | Link                               | Checked by                                                      |
| ------ | ---------------------------------- | --------------------------------------------------------------- |
| `s3`   | SigV4 presigned URL                | the bucket (the Worker rejects unsigned or expired links first) |
| `r2`   | HMAC token `?exp=<unix>&sig=<hex>` | the Worker                                                      |

R2 presigned URLs do not work on custom domains, so the `r2` driver checks its own token.

The `s3` driver forwards only `Range`, `If-None-Match`, `If-Modified-Since`, `If-Range` and `Accept-Encoding` to the
bucket. Cookies and `Authorization` never leave the Worker.

Every bucket response gets `X-Content-Type-Options: nosniff`,
`Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox` and
`Cross-Origin-Resource-Policy: cross-origin`, so an HTML or SVG file opened on the CDN host cannot run script. Images,
video and downloads work as usual. A browser may refuse to show a PDF in its built-in viewer under `sandbox`.

A cached copy stays reachable until its link expires, even after the file is deleted. Keep link lifetimes short.

### CORS

The Worker answers CORS itself, for both drivers and for public and private paths. `CORS_ORIGINS` lists the exact
origins whose pages may read files with `fetch()`, for example `https://app.example.com,http://localhost:3333`. A
request from a listed origin gets `Access-Control-Allow-Origin` with that origin, and `Range`, `Content-Range`, `ETag`
and `Content-Disposition` are readable. Other origins get no allow header, so the browser blocks the read. `<img>`,
`<video>` and plain links never need CORS.

- The Worker adds the CORS headers after the cache, so every listed origin gets the right header from one cached copy.
  The app needs no special link for `fetch()`.
- Preflight `OPTIONS` requests from a listed origin get `204`, for `GET` and `HEAD` with `Range` and conditional
  headers. Other `OPTIONS` requests get `405`.
- `*` is not supported. Requests never carry cookies.
- Unset: no CORS headers, and `fetch()` from another origin fails.

## Configuration

Vars come from the build environment. `cloudflare.config.ts` stops the build when a required var is missing or invalid.

| Name                        | Driver | Value                                                                     |
| --------------------------- | ------ | ------------------------------------------------------------------------- |
| `WORKER_NAME`               | both   | Worker to deploy (default `worker-cdn`). Build only.                      |
| `STORAGE_DRIVER`            | both   | `s3` or `r2`. Required.                                                   |
| `PUBLIC_PATH_PREFIX`        | both   | Public path prefix, `*`, or unset.                                        |
| `PUBLIC_CACHE_TTL`          | both   | Public cache seconds. Default `86400`.                                    |
| `CORS_ORIGINS`              | both   | Comma list of exact origins allowed to `fetch()` files. See CORS.         |
| `STORAGE_BUCKET`            | both   | Bucket name. Required for `r2` and for `s3` with path style.              |
| `STORAGE_HOSTNAME`          | `s3`   | Bucket host, e.g. `<bucket>.s3.<region>.backblazeb2.com`.                 |
| `STORAGE_REGION`            | `s3`   | Region, e.g. `us-west-004`.                                               |
| `STORAGE_ACCESS_KEY_ID`     | `s3`   | Read-only key ID. A var or a secret.                                      |
| `STORAGE_FORCE_PATH_STYLE`  | `s3`   | `true` for path-style providers. Default `false`.                         |
| `STORAGE_SECRET_ACCESS_KEY` | `s3`   | Secret. Required when a public path exists.                               |
| `SIGNING_KEY`               | `r2`   | Secret, e.g. `openssl rand -hex 32`. Required when a private path exists. |

With path style, the Worker adds `/<bucket>` to the upstream path. CDN URLs never contain the bucket name.

Each deploy replaces all vars and bindings on the Worker with the ones above. Vars edited in the dashboard are lost on
the next deploy. Secrets are kept: set them once with
`cf workers secrets update <NAME> --worker <worker-name> --type secret_text`. Never add a build variable with the same
name as a Worker secret.

### Bucket

- `s3`: create a read-only key scoped to the public prefix (or the whole bucket for `*`). Set the bucket's default
  `Cache-Control` to `public, max-age=86400` so the edge caches public files.
- Backblaze B2: set daily caps and turn on email alerts in **Caps & Alerts**, so a traffic spike cannot grow the bill
  and you hear about it before images stop loading.
- `r2`: create a private bucket. Do not enable public access.
- Bucket CORS rules do not apply to downloads through the Worker. A bucket needs CORS rules only when browsers upload to
  it directly (presigned `PUT`), and then only for `PUT` from the app's origins.

### Zone

Set **Caching > Configuration > Browser Cache TTL** to **Respect Existing Headers** on every zone that serves the
Worker. Any other value can make browsers keep private files after their link expires.

## Apps and environments

Deploy one Worker per app per environment (for example `studio-cdn-dev`, `studio-cdn-stg`, `studio-cdn-prod`), each with
its own bucket, read-only key, CDN host and vars. One app's or one environment's traffic, caps and secrets never touch
another's, and Cloudflare bills Workers per account, not per Worker.

Checklist for a new app or environment:

1. Create a private bucket for it (see Bucket), with caps and alerts on Backblaze.
2. Create a read-only key for the Worker, scoped to the public prefix. The app keeps its own key for presigning and
   uploads.
3. Create the Worker in Workers Builds from this repo (see Deployment), with `WORKER_NAME` and the vars. Set
   `CORS_ORIGINS` to the app's origins in that environment before the first deploy, otherwise `fetch()` from the app
   fails.
4. Set the secret (`STORAGE_SECRET_ACCESS_KEY` or `SIGNING_KEY`), then add a custom domain to the Worker. Check the
   zone's Browser Cache TTL (see Zone).
5. If browsers upload straight to the bucket, add a bucket CORS rule for `PUT` from the app's origins. Downloads need no
   bucket CORS rule.
6. In the app, set the CDN base URL and build links as described in App integration. Unit-test the link rewrite.
7. After the first deploy, open a public file, a private link, and one `fetch()` flow (for example a multi-file
   download) in the browser.

## Deployment

### Workers Builds

Connect the repo in **Worker > Settings > Build**. A push to the production branch deploys every Worker connected to it.

| Setting         | Value                       |
| --------------- | --------------------------- |
| Build command   | `npx cf build`              |
| Deploy command  | `npx cf deploy --prebuilt`  |
| Build variables | `WORKER_NAME` plus the vars |

To change a var, edit the build variable and redeploy.

### Manual

Keep one env file per environment outside this folder, then:

```bash
set -a; . ../cdn-stg.env; set +a; npm run deploy
```

Add `-- --secrets-file .secrets.env` on the first deploy to upload secrets. Keep that file out of git.

## App integration

- Public files: link `https://<cdn>/<prefix>/<key>`. Never overwrite a public key: put a content hash or a version in
  it, because the edge and browsers keep a copy for the full TTL.
- Private files, `s3`: presign `GET` against the bucket, then replace the bucket base URL with `https://<cdn>`. The same
  link also works for `HEAD`: the Worker sends it to the bucket as `GET`. The base URL depends on
  `STORAGE_FORCE_PATH_STYLE`, which must match how the app presigns:
  - `false` (default, Backblaze B2, AWS S3): `https://<bucket>.<host>`.
  - `true` (MinIO, Garage, and others): `https://<host>/<bucket>`.
  - Keep the rest of the URL byte for byte: do not decode, re-encode or reorder the path or the query, or the signature
    fails.
  - Example: `https://<bucket>.s3.us-west-004.backblazeb2.com/photos/a.jpg?X-Amz-Algorithm=...&X-Amz-Signature=...`
    becomes `https://<cdn>/photos/a.jpg?X-Amz-Algorithm=...&X-Amz-Signature=...`.
- Private files, `r2`: sign the URL-encoded path with `SIGNING_KEY`:

```ts
import { createHmac } from "node:crypto"

function signUrl(path: string, ttlSeconds = 900) {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds
  const sig = createHmac("sha256", process.env.SIGNING_KEY).update(`${path}\n${exp}`).digest("hex")
  return `${process.env.CDN_BASE_URL}${path}?exp=${exp}&sig=${sig}`
}
```

Round the signing time or `exp` (e.g. to the hour) so users share edge cache hits. Uploads bypass the Worker: presign
`PUT` against the bucket directly.

App tests can keep using a local S3 server without the Worker. The Worker's side of the contract above is tested in this
repo against a real S3 server, so an app only needs a unit test that its link rewrite follows these rules. The dev and
staging Workers cover the deployed setup.

To remove a file from the edge cache (a wrong upload, a takedown), delete it from the bucket, then purge it in
**Caching > Configuration > Purge Cache** of the zone that runs the Worker:

- `s3`: purge by URL, using the bucket URL the Worker fetches (`https://<bucket host>/<key>`, or
  `https://<host>/<bucket>/<key>` with path style), not the CDN URL.
- `r2`: use **Purge Everything**. Entries stored by the Worker cannot be purged by URL.

Browsers that already hold a public file keep it until `PUBLIC_CACHE_TTL` ends.

## Logs

Invocation logs and traces are off, because they record full URLs and private URLs carry signatures. The Worker logs
only failed bucket calls, with the status, the path, and the bucket's error code and message: 403, 429 and 5xx from an
`s3` bucket, an `s3` timeout (504) or failed connection (502), and any R2 error except an unsatisfiable range (the
client gets 502). Use the Worker dashboard for request counts and error rates.

## Development

```bash
npm install       # also installs the pre-commit hook
npm test          # unit tests for both drivers
npm run test:integration  # the Worker in workerd against a local S3 server (Garage, needs Docker) and the R2 simulator
npm run lint      # ESLint
npm run check     # formatting
npm run dev       # local Worker
```

The pre-commit hook (`lefthook.yml`) runs gitleaks, Prettier, and ESLint on staged files. It needs `gitleaks` on your
PATH (`brew install gitleaks`). CI (`.github/workflows/ci.yml`) runs lint, format, tests, and a full-history gitleaks
scan on every pull request and push to `main`.

`cf` loads `cloudflare.config.ts` for every command run in this folder, so export an env file first
(`set -a; . ../cdn-dev.env; set +a`).
