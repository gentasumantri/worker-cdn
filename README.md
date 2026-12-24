# worker-cdn-s3

Cloudflare Worker that fronts a private bucket as a CDN. One codebase, two storage drivers with the same behavior:

- `s3`: any S3-compatible bucket (Backblaze B2, AWS S3, MinIO, Wasabi, and others) through SigV4.
- `r2`: Cloudflare R2 through a Worker binding.

Pick the driver per Worker with `STORAGE_DRIVER`.

## How it works

- **Public prefix** (set via `PUBLIC_PATH_PREFIX`): served without a signed link and cached at Cloudflare. The query
  string is ignored, so `?x=1` cannot skip the cache. Successful responses carry
  `Cache-Control: public, max-age=<PUBLIC_CACHE_TTL>, immutable`; error responses are never cached (`no-store`).
- **Everything else**: needs a signed link issued by the app server after it authorizes the user. The link style follows
  each platform's practice (see the table below). Successful responses are cached at the edge (and in the browser) only
  until the link expires, so an expired link never keeps working from cache. Revoking access early (deleting the file or
  the key) does not evict copies already cached; they stay reachable until the link expires, so keep link lifetimes
  short. Unsigned, expired, and error responses are never cached.

|               | `s3`                                                    | `r2`                                                  |
| ------------- | ------------------------------------------------------- | ----------------------------------------------------- |
| Public read   | Worker signs `GET` with its read-only key               | Worker reads through the `BUCKET` binding             |
| Private link  | App-presigned SigV4 URL, forwarded as-is                | HMAC token `?exp=<unix>&sig=<hex>` with `SIGNING_KEY` |
| Who checks it | The bucket                                              | The Worker                                            |
| Why           | Presigned URLs are the S3 standard and work on any host | R2 presigned URLs do not work on custom domains       |

Both drivers support `Range` (206 partial content) and `HEAD` on every path.

`PUBLIC_PATH_PREFIX` modes:

| Value           | Behavior                                                |
| --------------- | ------------------------------------------------------- |
| `<path-prefix>` | `/<path-prefix>/*` public and cached, rest needs a link |
| `*`             | every path public and cached (full public CDN)          |
| unset           | nothing public, every path needs a signed link          |

No writes, no listing, no bucket config access through this Worker. Paths ending in `/` return 404.

## Supported providers

### `s3` driver

Any S3-compatible storage with SigV4 auth. The default address style is virtual-hosted (bucket in the hostname):

| Provider              | `STORAGE_HOSTNAME` pattern                 |
| --------------------- | ------------------------------------------ |
| Backblaze B2          | `<bucket>.s3.<region>.backblazeb2.com`     |
| Linode Object Storage | `<bucket>.<region>.linodeobjects.com`      |
| DigitalOcean Spaces   | `<bucket>.<region>.digitaloceanspaces.com` |
| Wasabi                | `<bucket>.s3.<region>.wasabisys.com`       |
| Vultr Object Storage  | `<bucket>.<region>.vultrobjects.com`       |
| AWS S3                | `<bucket>.s3.<region>.amazonaws.com`       |

For providers that need path-style addressing (bucket in the path, e.g. MinIO or a custom endpoint), set
`STORAGE_FORCE_PATH_STYLE=true`, `STORAGE_HOSTNAME=<endpoint host>`, and `STORAGE_BUCKET=<bucket>`. CDN URLs never
contain the bucket name in either style; the Worker adds `/<bucket>` itself.

### `r2` driver

Cloudflare R2 in the same account as the Worker. Set `STORAGE_BUCKET=<bucket>`; it is bound as `BUCKET`. Do not add the
binding in the dashboard; the next deploy wipes it. Keep the bucket private: the Worker is the only path to it.

## Deployment

### Manual

One codebase serves many apps. Each app keeps one env file per environment (dev, stg, prod) in its own repo, outside
this Worker's folder:

```
infra/
  cdn-dev.env
  cdn-stg.env
  worker-cdn-s3/
```

`infra/cdn-stg.env` for the `s3` driver:

```bash
WORKER_NAME=app-cdn-stg
STORAGE_DRIVER=s3
STORAGE_HOSTNAME=<bucket>.s3.<region>.backblazeb2.com
STORAGE_REGION=<region>
STORAGE_ACCESS_KEY_ID=<key id>
PUBLIC_PATH_PREFIX=public
PUBLIC_CACHE_TTL=86400
```

`infra/cdn-stg.env` for the `r2` driver:

```bash
WORKER_NAME=app-cdn-stg
STORAGE_DRIVER=r2
STORAGE_BUCKET=<bucket>
PUBLIC_PATH_PREFIX=public
PUBLIC_CACHE_TTL=86400
```

Deploy:

```bash
cd infra/worker-cdn-s3
npm install
set -a; . ../cdn-stg.env; set +a; npm run deploy
```

`cloudflare.config.ts` runs only at build time. It reads the Worker name and vars from the build environment (your shell
for a manual deploy, the build variables for Workers Builds) and stops the build with a clear error when a required var
is missing or invalid. `WORKER_NAME` defaults to `worker-cdn-s3`. Each deploy replaces all vars and bindings with the
ones in the file: a var missing from the file is removed from the Worker, and vars set in the dashboard are wiped.
Secrets survive deploys. The env file holds no secrets, so it can be committed.

The first deploy of a new Worker needs its secrets up front (see Variables and secrets for which ones). Keep this file
out of git and delete it after:

```bash
# .secrets.env
STORAGE_SECRET_ACCESS_KEY=...   # s3 with a public route
SIGNING_KEY=...                 # r2 with a private route
```

```bash
set -a; . ../cdn-stg.env; set +a; npm run deploy -- --secrets-file .secrets.env
```

### Auto via Workers Builds

Connect the GitHub repo in **Worker > Settings > Build > Git integration**. Every push to the production branch deploys
every Worker connected to this repo.

| Setting         | Value                       |
| --------------- | --------------------------- |
| Build command   | `npx cf build`              |
| Deploy command  | `npx cf deploy --prebuilt`  |
| Path            | empty (repo root)           |
| Build variables | `WORKER_NAME` plus the vars |

Without build variables the build fails (`STORAGE_DRIVER` is required) and the live Worker keeps running. Set
`WORKER_NAME` to the connected Worker's name. Keep secrets on the Worker, not in build variables: the deploy never reads
or uploads them. Never add a build variable with the same name as an existing Worker secret.

Change a var in the build variables, then redeploy (push or **Retry build**). A var edited on the Worker in the
dashboard takes effect at once but is wiped by the next deploy.

## Configuration

### 1. Bucket prep

`s3`: create a read-only application/access key scoped to your bucket. Scope it to the path matching
`PUBLIC_PATH_PREFIX` (e.g. `public/`). For `PUBLIC_PATH_PREFIX=*` scope to the whole bucket. If `PUBLIC_PATH_PREFIX` is
unset (all-private mode), the Worker does not sign anything, so this key can be omitted.

Set the bucket's default `Cache-Control` header so Cloudflare caches the public prefix (without it the edge returns
`BYPASS`). Private responses ignore it and stay capped at the link expiry:

```
Cache-Control: public, max-age=86400
```

Backblaze B2 example:

```bash
b2 bucket update <bucket> --bucket-info '{"Cache-Control":"public, max-age=86400"}'
```

`r2`: create a private bucket. Do not enable public access.

```bash
npx cf r2 buckets create --name <bucket-name>
```

### 2. Variables and secrets

Vars come from the build environment at deploy (see Deployment). Secrets are set once with
`cf workers secrets update <NAME> --worker <worker-name> --type secret_text` or in **Worker > Settings > Variables and
Secrets**, and survive deploys.

| Type   | Name                        | Driver | Value                                                                   |
| ------ | --------------------------- | ------ | ----------------------------------------------------------------------- |
| Var    | `STORAGE_DRIVER`            | both   | `s3` or `r2` (required)                                                 |
| Var    | `PUBLIC_PATH_PREFIX`        | both   | optional, see How it works                                              |
| Var    | `PUBLIC_CACHE_TTL`          | both   | edge cache seconds for public files (default `86400`)                   |
| Var    | `STORAGE_HOSTNAME`          | `s3`   | bucket hostname (see Supported providers), required                     |
| Var    | `STORAGE_REGION`            | `s3`   | region code (e.g. `us-west-004`, `us-east-1`)                           |
| Var    | `STORAGE_ACCESS_KEY_ID`     | `s3`   | access key ID from step 1 (or set as a secret)                          |
| Var    | `STORAGE_FORCE_PATH_STYLE`  | `s3`   | `true` or `false` (default `false`)                                     |
| Var    | `STORAGE_BUCKET`            | both   | bucket name; required for `r2` and for `s3` with path style             |
| Secret | `STORAGE_SECRET_ACCESS_KEY` | `s3`   | secret access key from step 1, required when there is a public route    |
| Secret | `SIGNING_KEY`               | `r2`   | high-entropy string (e.g. `openssl rand -hex 32`), required for private |

`cf deploy` refuses to deploy until each required secret exists on the Worker.

To keep a var out of the build environment, set it as a secret instead and remove it from the build variables. Never set
plain vars in the dashboard: the next deploy wipes them.

For local dev, put vars and secrets in `.dev.vars` (gitignored).

### 3. Custom domain

Add via **Worker > Settings > Domains & Routes > Add Custom Domain**. `cloudflare.config.ts` declares no routes.

### 4. Zone cache settings (required)

In the CDN domain's zone, set **Caching > Configuration > Browser Cache TTL** to **Respect Existing Headers**. Any other
value raises a shorter browser `max-age` up to that TTL, so browsers keep private files after their link expires. The
Worker cannot prevent this; it is applied after the Worker responds. Check it on every zone that serves this Worker.

## App integration

- **Public files**: store under `PUBLIC_PATH_PREFIX` and link `https://<cdn>/<prefix>/<key>` directly, no signing. Use
  unique keys (e.g. random names) so replaced files never collide with the one-day edge copy.
- **Private files, `s3`**: presign `GET` against the bucket, then replace the bucket base URL with the CDN domain. The
  base URL is `https://<bucket host>` (virtual-hosted) or `https://<endpoint host>/<bucket>` (path style). Path after
  the bucket and query stay unchanged.
- **Private files, `r2`**: sign `<path>\n<exp>` with `SIGNING_KEY`. The key must match the Worker's secret.

  ```ts
  import { createHmac } from "node:crypto"

  function signUrl(path: string, ttlSeconds = 900) {
    const exp = Math.floor(Date.now() / 1000) + ttlSeconds
    const sig = createHmac("sha256", process.env.SIGNING_KEY).update(`${path}\n${exp}`).digest("hex")
    return `${process.env.CDN_BASE_URL}${path}?exp=${exp}&sig=${sig}`
  }
  ```

  `path` is the URL-encoded path as it appears in the link (e.g. `/files/a%20b.pdf`).

- **Shared edge cache**: signed links are deterministic. Round the signing time or `exp` (e.g. to the hour) and make the
  lifetime longer than the rounding window (e.g. 2 hours), so everyone gets the same URL within that window and hits the
  edge cache. Without rounding every URL is unique: still safe, just no shared hits.
- **Uploads** never go through the Worker (`PUT` returns 405). Presign `PUT` against the bucket and add a bucket CORS
  rule for the app origin.
- **Logs**: with `invocationLogs: true` (in `cloudflare.config.ts`) the Worker logs full request URLs, including
  signatures. Anyone who can read the logs can reuse a link until it expires.

## Verification

```bash
# CDN public path (cached after first MISS):
curl -I https://cdn.example.com/public/avatars/<id>                 # 200
curl -H "Range: bytes=0-99" -o /dev/null -w '%{http_code}\n' \
  https://cdn.example.com/public/avatars/<id>                       # 206

# s3: direct upstream blocked (bucket is private):
curl -I https://<STORAGE_HOSTNAME>/public/avatars/<id>              # 403

# s3: CDN private path (presigned by app):
curl -I "https://cdn.example.com/<key>?X-Amz-Signature=..."         # 200, cached until the signature expires
                                                                     # 403 if tampered, 401 if unsigned or expired

# r2: CDN private path (HMAC token):
curl -I https://cdn.example.com/files/<key>                         # 403 without token
curl -I "https://cdn.example.com/files/<key>?exp=<unix>&sig=<hex>"  # 200; 403 if tampered or expired
```

## Operations

```bash
npm run dev                                        # local Worker (reads .dev.vars)
npx cf observability tail --worker <worker-name>   # tail production logs
```

## Development

```bash
npm install
npm run format    # prettier: auto-format
npm run check     # prettier: check formatting (CI)
npm test          # node:test unit tests
```
