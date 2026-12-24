# Environment Variables

The `@appstrate/env` Zod schema (`packages/env/src/index.ts`) validates the platform's variables at boot. It wins over this page on any conflict.

This page also lists variables read elsewhere: by the sidecar, the CLI, the Bun runtime or a module. Their notes are tagged **[not in the Zod schema]**.

For contributors:

- `bun run verify:env-docs` (part of `bun run check`) fails when a schema key, or a key of an `.env.example` file, has no row here.
- It cannot see a variable read straight from `process.env`. Add that row in the same commit.
- Infrastructure credentials the platform never reads (`POSTGRES_*`, `MINIO_ROOT_*`, `AWS_*`) need no row: `INFRA_ENV_KEYS` in `packages/env/src/env-key-inventory.ts`.
- Code reads the schema through `getEnv()`, which validates once and caches.

| Variable                       | Required | Default                 | Notes                                                                                                                                                                |
| ------------------------------ | -------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_URL`                      | No       | `http://localhost:3000` | Public address of the instance, an origin only. HTTPS in production, except on loopback. See [Public address](#public-address).                                      |
| `PORT`                         | No       | `3000`                  | Server port                                                                                                                                                          |
| `TRUSTED_ORIGINS`              | No       | `""`                    | Other web origins allowed to call the API with cookies, comma-separated, as `scheme://host[:port]`. See [Public address](#public-address).                           |
| `TRUST_PROXY`                  | No       | `false`                 | `false`, `true` (one proxy) or the number of proxies that add to `X-Forwarded-For`. See [Client IP behind a proxy](#client-ip-behind-a-proxy).                       |
| `DATABASE_URL`                 | No       | -                       | PostgreSQL connection. When absent, falls back to PGlite (embedded PostgreSQL)                                                                                       |
| `PGLITE_DATA_DIR`              | No       | `./data/pglite`         | PGlite data directory (used when `DATABASE_URL` is absent)                                                                                                           |
| `REDIS_URL`                    | No       | -                       | Redis connection string. When absent, falls back to in-memory adapters (single-instance only)                                                                        |
| `BETTER_AUTH_SECRET`           | Yes      | -                       | Signs until `BETTER_AUTH_SECRETS` is set; then decrypts data written before the keyring                                                                              |
| `BETTER_AUTH_SECRETS`          | No       | -                       | Auth secret keyring, `<version>:<secret>[,…]`, current secret first. See [Rotating auth secrets](#rotating-auth-secrets).                                            |
| `CONNECTION_ENCRYPTION_KEY`    | Yes      | -                       | 32 bytes, base64-encoded. Primary key used for new ciphertexts (v1 envelope: `v1:<kid>:<base64(iv\|authTag\|ciphertext)>`)                                           |
| `CONNECTION_ENCRYPTION_KEY_ID` | No       | `k1`                    | Active kid embedded in newly-encrypted credential blobs. Must match `/^[A-Za-z0-9_-]{1,32}$/`. Stable across deploys; only flip when promoting a freshly-rotated key |
| `CONNECTION_ENCRYPTION_KEYS`   | No       | `"{}"`                  | JSON map `{ kid: key }` of retired keys, used only to decrypt. See [Rotating `CONNECTION_ENCRYPTION_KEY`](#rotating-connection_encryption_key).                      |
| `UPLOAD_SIGNING_SECRET`        | Yes      | -                       | Signs upload and file preview tokens. Comma-separated keys, 16 characters or more each. The first signs, all verify.                                                 |
| `CONNECT_SESSION_SECRET`       | Yes      | -                       | Signs the short-lived tokens behind the integration **Connect** button. Same key list format as `UPLOAD_SIGNING_SECRET`.                                             |
| `RUN_TOKEN_SECRET`             | Yes      | -                       | Signs run tokens. Same key list format as `UPLOAD_SIGNING_SECRET`. Drop an old key once the runs in flight have ended.                                               |
| `NODE_ENV`                     | No       | `development`           | `development` \| `production` \| `test`. Gates production-only invariants (e.g. APP_URL https)                                                                       |
| `LOG_LEVEL`                    | No       | `info`                  | `debug`, `info`, `warn` or `error`. `debug` also logs one line per request, without the raw path.                                                                    |
| `API_BODY_LIMIT_BYTES`         | No       | `10485760`              | Cap on every request body. Some routes have their own lower or higher cap.                                                                                           |

## Modules and migrations

| Variable                  | Required | Default                                                     | Notes                                                                                                                                                       |
| ------------------------- | -------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MODULES`                 | No       | `"oidc,webhooks,mcp,core-providers,@appstrate/module-chat"` | Comma-separated modules to load at boot. `none` boots with no module; an empty value means the default. See [Modules](#modules).                            |
| `MODULE_CONTRACT_ENFORCE` | No       | `fail`                                                      | `fail` or `warn`: what boot does with a module built for another `@appstrate/core` version. See [Modules](#modules).                                        |
| `MIGRATIONS_ON_BOOT`      | No       | `apply`                                                     | `apply` runs pending database migrations at boot. `verify` runs none and refuses to start while one is pending. See [Migrations](#migrations).              |
| `MIGRATIONS_DATA_SCRIPTS` | No       | -                                                           | `apply-disposable-data` runs pending data scripts before the platform starts. Only for a deployment whose data you can lose. See [Migrations](#migrations). |

## Accounts and sign-in

| Variable                            | Required | Default         | Notes                                                                                                                                                                                  |
| ----------------------------------- | -------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AUTH_DISABLE_SIGNUP`               | No       | `false`         | `true` blocks new accounts. Still allowed: a pending invitation, and an address in `AUTH_PLATFORM_ADMIN_EMAILS` or `AUTH_BOOTSTRAP_OWNER_EMAIL` once proven.                           |
| `AUTH_DISABLE_ORG_CREATION`         | No       | `false`         | Restricts `POST /api/orgs` to platform admins. Org-less users see "Waiting for invitation" instead of `/onboarding/create`                                                             |
| `AUTH_PLATFORM_ADMIN_EMAILS`        | No       | `""`            | Comma-separated addresses of platform admins. They pass both `AUTH_DISABLE_*` locks. See [Proving an address](#proving-an-address).                                                    |
| `AUTH_ALLOWED_SIGNUP_DOMAINS`       | No       | `""`            | Comma-separated email domain allowlist (case-insensitive, no leading `@`). Validated at boot to reject malformed entries                                                               |
| `AUTH_BOOTSTRAP_OWNER_EMAIL`        | No       | `""`            | Address that owns the instance: the first organization is created for it. See [Proving an address](#proving-an-address).                                                               |
| `AUTH_BOOTSTRAP_ORG_NAME`           | No       | `Default`       | Display name of the bootstrap org. Slug derived from the name                                                                                                                          |
| `AUTH_BOOTSTRAP_TOKEN`              | No       | `""`            | One-time token the operator redeems at `<APP_URL>/claim` to create the owner account. 22 to 128 base64url characters. See [Proving an address](#proving-an-address).                   |
| `AUTH_SESSION_COOKIE_CACHE_SECONDS` | No       | `0`             | `0` reads each session from the database. Above 0, a signed-out or revoked session keeps working for up to that many seconds.                                                          |
| `OIDC_INSTANCE_CLIENTS`             | No       | `"[]"`          | JSON array of instance-level OAuth clients, created at boot by the `oidc` module. A client that differs from the stored one fails boot. Format: `apps/api/src/modules/oidc/README.md`. |
| `GOOGLE_CLIENT_ID`                  | No       | -               | Google OAuth client ID (enables Google sign-in when both Google vars are set)                                                                                                          |
| `GOOGLE_CLIENT_SECRET`              | No       | -               | Google OAuth client secret                                                                                                                                                             |
| `GITHUB_CLIENT_ID`                  | No       | -               | GitHub OAuth App client ID (enables GitHub sign-in when both GitHub vars are set)                                                                                                      |
| `GITHUB_CLIENT_SECRET`              | No       | -               | GitHub OAuth App client secret                                                                                                                                                         |
| `MICROSOFT_CLIENT_ID`               | No       | -               | Microsoft Entra ID client ID. Sign-in turns on when both Microsoft variables are set. See [Microsoft sign-in](#microsoft-sign-in).                                                     |
| `MICROSOFT_CLIENT_SECRET`           | No       | -               | Microsoft Entra ID client secret                                                                                                                                                       |
| `MICROSOFT_TENANT_ID`               | No       | `organizations` | Who can sign in: `organizations`, `common`, `consumers` or a tenant GUID. Tenant guests are refused.                                                                                   |
| `COOKIE_DOMAIN`                     | No       | -               | Cookie domain for cross-subdomain auth                                                                                                                                                 |
| `SMTP_HOST`                         | No       | -               | SMTP server host (enables email verification when all SMTP vars are set)                                                                                                               |
| `SMTP_PORT`                         | No       | `587`           | SMTP server port                                                                                                                                                                       |
| `SMTP_USER`                         | No       | -               | SMTP authentication username                                                                                                                                                           |
| `SMTP_PASS`                         | No       | -               | SMTP authentication password                                                                                                                                                           |
| `SMTP_FROM`                         | No       | -               | Sender email address for verification emails                                                                                                                                           |
| `LEGAL_TERMS_URL`                   | No       | -               | Footer link to terms (optional)                                                                                                                                                        |
| `LEGAL_PRIVACY_URL`                 | No       | -               | Footer link to privacy policy (optional)                                                                                                                                               |

## Models

| Variable                              | Required | Default                                   | Notes                                                                                                                                                         |
| ------------------------------------- | -------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SYSTEM_PROVIDER_KEYS`                | No       | `"[]"`                                    | JSON array of model provider keys and models offered to every organization. See [System model keys](#system-model-keys).                                      |
| `MODEL_CATALOG_URL`                   | No       | `https://get.appstrate.dev/model-catalog` | Where the signed list of new models is read from, at start and every hour. `off` disables it. See `docs/architecture/MODEL_CATALOG.md`.                       |
| `MODEL_RETRY_ENABLED`                 | No       | `true`                                    | Retry a model call on a temporary 429 or 5xx: 4 retries, after 2, 4, 8 and 16 s. `false` turns it off.                                                        |
| `MODEL_COMPACTION_ENABLED`            | No       | `true`                                    | Compact the model context when it fills up. `false` turns it off.                                                                                             |
| `LLM_PROXY_LIMITS`                    | No       | `"{}"`                                    | JSON object capping the LLM proxy. Keys: `rate_per_min` (60), `max_request_bytes` (10 MiB). An unknown key fails boot. See [LLM proxy](#llm-proxy).           |
| `LLM_PROXY_FIRST_RESPONSE_TIMEOUT_MS` | No       | `60000` (60 s)                            | How long a model provider may take to start a streamed answer. See [LLM proxy](#llm-proxy).                                                                   |
| `LLM_PROXY_STREAM_IDLE_TIMEOUT_MS`    | No       | `120000` (120 s)                          | Longest silence inside a streamed model answer. See [LLM proxy](#llm-proxy).                                                                                  |
| `CHAT_PI_MAX_CONCURRENCY`             | No       | `6`                                       | Most chat turns one API process runs at once. Set it from measured capacity. See [Run and chat capacity](#run-and-chat-capacity). **[not in the Zod schema]** |
| `CHAT_SELF_ORIGIN`                    | No       | `http://127.0.0.1:$PORT`                  | Origin the chat module uses to call its own API. It must be a loopback address, or boot fails. **[not in the Zod schema]**                                    |

## Integrations and outbound traffic

| Variable                            | Required | Default   | Notes                                                                                                                                                                                       |
| ----------------------------------- | -------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SYSTEM_INTEGRATIONS`               | No       | `"[]"`    | JSON array of OAuth clients the instance shares with its organizations. A wrong entry fails boot. See [Shared OAuth clients](#shared-oauth-clients).                                        |
| `CONNECT_SESSION_TTL_MS`            | No       | `600000`  | TTL for hosted-connect-portal session tokens, in milliseconds. Short by design: a connect token is a one-shot capability, not a session                                                     |
| `INTEGRATION_OAUTH_CIMD`            | No       | `on`      | `on` or `off`: how the platform registers itself with a remote MCP server's authorization server. See [Client registration](#client-registration-with-remote-mcp-servers).                  |
| `INTEGRATION_REFRESH_MAX_FAILURES`  | No       | `5`       | Failed token refreshes or 401 answers in a row before a connection asks to be reconnected. See [Failing connections](#failing-connections).                                                 |
| `INTEGRATION_REFRESH_GRACE_SECONDS` | No       | `259200`  | A token is flagged only once expired for longer than this (3 days).                                                                                                                         |
| `CREDENTIAL_PROXY_LIMITS`           | No       | `"{}"`    | JSON object capping the credential proxy. Keys: `rate_per_min` (100), `max_request_bytes` (10 MiB), `max_response_bytes` (50 MiB), `session_ttl_seconds` (3600). An unknown key fails boot. |
| `CONNECTION_CALLS_RETENTION_DAYS`   | No       | `90`      | Days the integration call journal is kept, 1 to 3650. Deleted daily at 03:37 UTC. Lowering it deletes rows for good.                                                                        |
| `PROXY_URL`                         | No       | -         | The one outbound proxy for runs, `http://[user:pass@]host[:port]`. See [Outbound proxy](#outbound-proxy).                                                                                   |
| `EGRESS_ALLOW_INTERNAL_HOSTS`       | No       | _(unset)_ | Comma-separated hostnames on private addresses that the platform may call. Unset blocks them all. See [details](#egress_allow_internal_hosts-full-semantics).                               |

## Runs

| Variable                              | Required | Default                                                     | Notes                                                                                                                                                                                                                                                                                                           |
| ------------------------------------- | -------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PLATFORM_RUN_LIMITS`                 | No       | `"{}"`                                                      | JSON object capping every run. Keys: `timeout_ceiling_seconds` (1800), `per_org_global_rate_per_min` (200), `max_concurrent_per_org` (50), `max_run_size` (`m`). An unknown key fails boot. See [Configuring run sizes](https://github.com/appstrate/appstrate/blob/main/docs/guides/configuring-run-sizes.md). |
| `INLINE_RUN_LIMITS`                   | No       | `"{}"`                                                      | JSON object capping inline runs. Keys: `rate_per_min` (60), `manifest_bytes` (65536), `prompt_bytes` (200000), `max_skills` (20), `retention_days` (30). An unknown key fails boot.                                                                                                                             |
| `RUN_LOOP_MAX_CONCURRENCY`            | No       | `100`                                                       | Most runs one API process drives at once. The others wait as `pending`. See [Run and chat capacity](#run-and-chat-capacity).                                                                                                                                                                                    |
| `BUN_CONFIG_MAX_HTTP_REQUESTS`        | No       | `256` (Bun's default; the shipped compose files set `1024`) | Most outbound requests open at once; past it Bun queues them silently. See [Run and chat capacity](#run-and-chat-capacity). **[not in the Zod schema]**                                                                                                                                                         |
| `RUN_BOOT_DEADLINE_SECONDS`           | No       | `300`                                                       | Longest a run may take to start: image pull and sandbox boot. Past it the run fails.                                                                                                                                                                                                                            |
| `RUN_HEARTBEAT_INTERVAL_SECONDS`      | No       | `15`                                                        | How often a runner reports that it is alive.                                                                                                                                                                                                                                                                    |
| `RUN_STALL_THRESHOLD_SECONDS`         | No       | `60`                                                        | A run silent for this long is failed. Use at least 3 times the heartbeat interval.                                                                                                                                                                                                                              |
| `RUN_WATCHDOG_INTERVAL_SECONDS`       | No       | `15`                                                        | Watchdog sweep interval                                                                                                                                                                                                                                                                                         |
| `RUN_WAIT_POLL_INTERVAL_MS`           | No       | `2000`                                                      | How often a waiting read of a run checks the database, in ms, when no notification arrives.                                                                                                                                                                                                                     |
| `REMOTE_RUN_SINK_DEFAULT_TTL_SECONDS` | No       | `7200`                                                      | Lifetime of a remote run's event sink when the caller asks for none.                                                                                                                                                                                                                                            |
| `REMOTE_RUN_SINK_MAX_TTL_SECONDS`     | No       | `86400`                                                     | Longest sink lifetime a caller can ask for.                                                                                                                                                                                                                                                                     |
| `REMOTE_RUN_REPLAY_WINDOW_SECONDS`    | No       | `600`                                                       | How long an event id is remembered to refuse a replay. Must be greater than `WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS`.                                                                                                                                                                                              |
| `REMOTE_RUN_BUFFER_FLUSH_MS`          | No       | `5000`                                                      | Out-of-order event buffer flush window. Terminal events (run.completed/failed/timeout/cancelled) flush immediately                                                                                                                                                                                              |
| `REMOTE_RUN_EVENT_LIMITS`             | No       | `"{}"`                                                      | JSON object: per-run event-route rate limits. Parsed at route-build time; reboot to apply                                                                                                                                                                                                                       |
| `WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS` | No       | `300`                                                       | Standard Webhooks timestamp tolerance. Cross-field rule: must be `< REMOTE_RUN_REPLAY_WINDOW_SECONDS` (validated at boot)                                                                                                                                                                                       |
| `TOOL_RESULT_BYTE_LIMIT`              | No       | `2048` (2 KiB)                                              | Read by a local `appstrate run` only: cap on each tool call's reported arguments and result. See [Tool result cap](#tool-result-cap). **[not in the Zod schema]**                                                                                                                                               |
| `AFPS_TRUST_ROOT`                     | No       | `"[]"`                                                      | JSON array of trusted publishers `{ keyId, publicKey, comment }` for `.afps-bundle` Ed25519 verification                                                                                                                                                                                                        |
| `AFPS_SIGNATURE_POLICY`               | No       | `warn`                                                      | `off`, `warn` or `required`: signature check of packages loaded for a run. See [Package signatures](#package-signatures).                                                                                                                                                                                       |
| `NOTIFICATIONS_RETENTION_DAYS`        | No       | `90`                                                        | Days a notification is kept, read or not, 1 to 3650. Deleted daily at 04:23 UTC. Lowering it deletes rows for good.                                                                                                                                                                                             |

## Sandbox and images

| Variable                              | Required    | Default                              | Notes                                                                                                                                                              |
| ------------------------------------- | ----------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SANDBOX_ADAPTER`                     | No          | -                                    | Sandbox backend: `docker`, or `firecracker` from its module. Unset means no sandbox. See [Sandbox](#sandbox).                                                      |
| `SANDBOX_EGRESS`                      | No          | `open`                               | `open` or `closed`: whether code in the sandbox can reach the Internet. See [Sandbox](#sandbox).                                                                   |
| `DOCKER_SOCKET`                       | No          | `/var/run/docker.sock`               | Path to Docker socket                                                                                                                                              |
| `PLATFORM_API_URL`                    | No          | -                                    | How sidecars reach the platform. Leave unset with Docker: the address is detected.                                                                                 |
| `SIDECAR_IMAGE`                       | No          | `appstrate-sidecar:latest`           | Sidecar image. Its tag must match `RUNNER_IMAGE_PI` and the platform version. See [Image versions](#image-versions).                                               |
| `RUNNER_IMAGE_PI`                     | No          | `appstrate-mcp-runner-pi:latest`     | Image that serves the sandbox tools (`@appstrate/sandbox`). Same tag as `SIDECAR_IMAGE`. See [Image versions](#image-versions).                                    |
| `RUNNER_IMAGE_NODE`                   | No          | `appstrate-mcp-runner-node:latest`   | Image for `node` MCP servers. **[not in the Zod schema]**                                                                                                          |
| `RUNNER_IMAGE_PYTHON`                 | No          | `appstrate-mcp-runner-python:latest` | Image for `python` MCP servers. **[not in the Zod schema]**                                                                                                        |
| `RUNNER_IMAGE_BUN`                    | No          | `appstrate-mcp-runner-bun:latest`    | Image for `bun` MCP servers. **[not in the Zod schema]**                                                                                                           |
| `RUNNER_IMAGE_UV`                     | No          | `appstrate-mcp-runner-uv:latest`     | Image for `uv` MCP servers. **[not in the Zod schema]**                                                                                                            |
| `RUNNER_IMAGE_BINARY`                 | No          | `appstrate-mcp-runner-binary:latest` | Image for `binary` MCP servers. **[not in the Zod schema]**                                                                                                        |
| `RUNTIME_IMAGE_WARM_INTERVAL_SECONDS` | No          | `300`                                | Docker only: how often the platform keeps the runtime images pulled and safe from pruning. `0` turns it off.                                                       |
| `SIDECAR_MAX_REQUEST_BODY_BYTES`      | No          | `10485760` (10 MiB)                  | Request body cap of the `api_call` and `api_upload` tools. At most 100 MiB; a wrong value fails start. **[not in the Zod schema]**                                 |
| `SIDECAR_MAX_MCP_ENVELOPE_BYTES`      | No          | `16777216` (16 MiB)                  | Cap on one MCP message in the sidecar. A larger one is a 413 that names this variable. **[not in the Zod schema]**                                                 |
| `APPSTRATE_MCP_TOOL_TIMEOUT_MS`       | No          | (MCP SDK default)                    | Timeout of one MCP tool call made by the sidecar, in ms. See [MCP tool timeout](#mcp-tool-timeout). **[not in the Zod schema]**                                    |
| `WORKSPACE_TMPFS_SIZE_MB`             | No          | `512`                                | Size of a run's in-memory workspace, in MB, at most 8192. `0` uses a disk volume without a size limit.                                                             |
| `WORKSPACE_INIT_IMAGE`                | No          | `busybox:1.37`                       | Small image that prepares a disk workspace, when `WORKSPACE_TMPFS_SIZE_MB=0`.                                                                                      |
| `WORKSPACE_MAX_FILES_BYTES`           | No          | `268435456`                          | Cap on the input files one run carries into its workspace (256 MiB).                                                                                               |
| `FIRECRACKER_RUNNER_URL`              | Conditional | -                                    | Address of the `appstrate-runner` daemon: `unix:///path.sock` or `http(s)://host:port`. See [Firecracker runner](#firecracker-runner). **[not in the Zod schema]** |
| `FIRECRACKER_RUNNER_TOKEN`            | Conditional | -                                    | Secret shared with the daemon, 16 characters or more. See [Firecracker runner](#firecracker-runner). **[not in the Zod schema]**                                   |
| `FIRECRACKER_RUNNER_TLS_REQUIRED`     | No          | -                                    | `0` allows plain `http://` to a remote runner, with a warning. Only on a link already encrypted, such as a VPN. **[not in the Zod schema]**                        |

## Files and storage

| Variable                              | Required | Default                         | Notes                                                                                                                                                                |
| ------------------------------------- | -------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `S3_BUCKET`                           | No       | -                               | S3 bucket name. When absent, falls back to filesystem storage (`FS_STORAGE_PATH`)                                                                                    |
| `S3_REGION`                           | No       | -                               | S3 region (e.g. `us-east-1`). Required when `S3_BUCKET` is set                                                                                                       |
| `S3_ENDPOINT`                         | No       | -                               | Custom S3 endpoint (for MinIO/R2/other S3-compatible)                                                                                                                |
| `S3_PUBLIC_ENDPOINT`                  | No       | -                               | Unset: uploads go through the platform, so the bucket can stay private. Set: browsers upload to this address. See [Uploads to S3](#uploads-to-s3).                   |
| `FS_STORAGE_PATH`                     | No       | `./data/storage`                | Filesystem storage path (used when `S3_BUCKET` is absent)                                                                                                            |
| `FILE_MAX_BYTES`                      | No       | `104857600`                     | Per-file ceiling (bytes) for a durable file (materialized upload or agent output). Over-cap writes return 413. Default 100 MiB                                       |
| `ORG_STORAGE_QUOTA_BYTES`             | No       | None (unlimited)                | Per-org durable-storage quota (bytes), checked synchronously against `organizations.files_bytes_used` (403 `storage_limit_exceeded` on over-cap). Absent ⇒ unlimited |
| `RUN_MAX_OUTPUT_BYTES`                | No       | `268435456`                     | Ceiling (bytes) on the total files a single run may publish as output. Default 256 MiB                                                                               |
| `RUN_MAX_FILES`                       | No       | `200`                           | Most files one run can take as input, and most it can publish. Over it: 413.                                                                                         |
| `FILE_RETENTION_DAYS`                 | No       | None (permanent)                | Default retention (days) applied as `expires_at` at file creation. Absent ⇒ files never auto-expire                                                                  |
| `STORAGE_DELETION_WORKER_INTERVAL_MS` | No       | `60000`                         | How often deleted files are removed from storage, in ms. A failed removal is retried until it works.                                                                 |
| `UPLOAD_RETENTION_HOURS`              | No       | `24`                            | How long an upload can be used again, for example by a rerun. `0` makes uploads single-use.                                                                          |
| `UPLOAD_MAX_ACTIVE_PER_ACTOR`         | No       | `50`                            | Most unused uploads one caller can hold. Over it: 429.                                                                                                               |
| `UPLOAD_STAGING_MAX_BYTES_PER_ORG`    | No       | `2147483648`                    | Cap on an organization's uploads still in the upload bucket, used ones included (2 GiB). Over it: 403.                                                               |
| `USERCONTENT_URL`                     | No       | None (same-origin on `APP_URL`) | Separate domain for HTML file previews. Its host must differ from `APP_URL`. See [Preview domain](#preview-domain).                                                  |

## Telemetry

These need `@appstrate/module-observability` in `MODULES`. See `docs/architecture/OBSERVABILITY.md`.

| Variable                      | Required | Default         | Notes                                                                                                                               |
| ----------------------------- | -------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `OTEL_ENABLED`                | No       | `false`         | `true` turns OpenTelemetry on without an endpoint set (`http://localhost:4318`). **[not in the Zod schema]**                        |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | No       | -               | OTLP/HTTP collector address. Setting it turns telemetry on. **[not in the Zod schema]**                                             |
| `OTEL_SERVICE_NAME`           | No       | `appstrate-api` | `service.name` on every span and metric. **[not in the Zod schema]**                                                                |
| `OTEL_TRUST_INCOMING_TRACE`   | No       | `false`         | `true` continues the caller's `traceparent`. Enable it only behind a gateway that controls that header. **[not in the Zod schema]** |

## Billing

These need `@appstrate/module-billing` in `MODULES`, which needs PostgreSQL.

| Variable                                  | Required    | Default | Notes                                                                                                                                 |
| ----------------------------------------- | ----------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `BILLING_RECONCILIATION_INTERVAL_SECONDS` | No          | `300`   | How often model usage is billed. `0` stops billing usage; pending Stripe cancellations are still retried. **[not in the Zod schema]** |
| `BILLING_RECONCILIATION_BATCH_SIZE`       | No          | `100`   | Most new usage rows billed per pass. With the replay window it must not exceed 1000, or boot fails. **[not in the Zod schema]**       |
| `BILLING_RECONCILIATION_REPLAY_WINDOW`    | No          | `200`   | Rows read again on each pass, so a late row is still billed. `0` can lose rows. **[not in the Zod schema]**                           |
| `BILLING_RECONCILIATION_MAX_GAP_SECONDS`  | No          | `86400` | Boot fails if billing was off longer than this and left a large backlog. `0` accepts any gap. **[not in the Zod schema]**             |
| `STRIPE_SECRET_KEY`                       | Conditional | -       | Stripe secret key. Required with the billing module. **[not in the Zod schema]**                                                      |
| `STRIPE_WEBHOOK_SECRET`                   | Conditional | -       | Verifies `POST /api/billing/webhooks`. Required with the billing module. **[not in the Zod schema]**                                  |
| `STRIPE_PRICE_ID_STARTER`                 | Conditional | -       | Stripe price of the starter plan. Required with the billing module. **[not in the Zod schema]**                                       |
| `STRIPE_PRICE_ID_PRO`                     | Conditional | -       | Stripe price of the pro plan. Required with the billing module. **[not in the Zod schema]**                                           |

## Build identity

| Variable      | Required | Default | Notes                                                                                                 |
| ------------- | -------- | ------- | ----------------------------------------------------------------------------------------------------- |
| `APP_VERSION` | No       | -       | Version of the build, set in the image. Do not set it by hand. See [Image versions](#image-versions). |
| `GIT_SHA`     | No       | -       | Short commit of the build, set in the image. Do not set it by hand.                                   |

## Modules

`MODULES` defaults to `oidc`, `webhooks`, `mcp` (the platform MCP server), `core-providers` (the built-in API-key model providers) and `@appstrate/module-chat`.

- Append an opt-in module to the list; the Progressive Infrastructure page lists them. Any npm specifier works for a module you install yourself.
- Removing a module is the only way to disable its model providers. There is no per-provider switch.
- `@appstrate/module-billing` keeps its tables in the platform database (`DATABASE_URL`), so it refuses to start on PGlite.

A module declares which `@appstrate/core` versions it supports, in its `package.json`. When this platform's core version is outside that range, `MODULE_CONTRACT_ENFORCE=fail` refuses to boot and names both versions. `warn` logs it and boots. With `warn`, an outdated module can call a service whose signature changed, and fail without saying so. A range that cannot be read is always a warning.

`MODULE_CONTRACT_POLICY` is another setting: it belongs to `scripts/verify-module-contract.ts`, in development and CI, and is never read at boot.

## Migrations

`MIGRATIONS_ON_BOOT=apply` runs the pending core migrations at boot, under a database lock. `verify` runs none and refuses to start while any is pending, naming them. Use `verify` when a separate step owns migrations, such as the compose `appstrate-migrate` service (`bun packages/db/src/migrate.ts`).

- `verify` requires `DATABASE_URL`: an embedded PGlite database opens in one process only.
- It does not cover `@appstrate/module-billing`, which applies its own migrations when it starts.

A data script is a one-time fix of rows that an upgrade needs. While one is pending, boot refuses and names it. `MIGRATIONS_DATA_SCRIPTS` is read by the compose `appstrate-data-scripts` service, not by the platform.

- Unset, the service exits at once. You run the scripts yourself: `scripts/migration/README.md`.
- `apply-disposable-data` runs each pending TypeScript script with `--apply` before the platform starts. If one fails, or anything stays pending, the platform stays down. A `.sql` script is never run automatically.
- Any other value fails the service. The setting requires `DATABASE_URL`.

Use it only where the data can be lost, such as staging (`docs/deployment/STAGING.md`). In production, rehearse each script on a copy of the database first.

## Rotating auth secrets

In `BETTER_AUTH_SECRETS`, the first secret signs and encrypts. Every listed secret can verify and decrypt.

1. Add a new version at the front of the list and restart.
2. Leave `BETTER_AUTH_SECRET` unchanged: it still decrypts data written before the list.

A rotation ends what was signed with the current secret only: sessions, social sign-ins in progress and email links.

To retire a version, or a leaked `BETTER_AUTH_SECRET`, delete the rows of the `jwks` table. The next signature creates a key under the current secret. Outstanding JWTs and CLI tokens stop working.

## Proving an address

An address in `AUTH_PLATFORM_ADMIN_EMAILS` or `AUTH_BOOTSTRAP_OWNER_EMAIL` gets an account only once ownership is proven, by one of:

- `AUTH_BOOTSTRAP_TOKEN`, redeemed at `/claim`;
- a social sign-in whose provider verified the address;
- a magic link.

The email and password sign-up form never creates that account. An account that already holds the address is not checked again.

`appstrate install` generates `AUTH_BOOTSTRAP_TOKEN` on a closed install and writes it to `.env`.

- With `AUTH_BOOTSTRAP_OWNER_EMAIL` set, the token claims that address only.
- It works once, and not while any organization exists.
- Remove it from `.env` once used: if every organization is deleted, it works again after a restart.

## Microsoft sign-in

The redirect URI is `{APP_URL}/api/auth/callback/microsoft`. The app registration must send the optional ID token claims `email` and `xms_edov`. A Microsoft identity is accepted only when Entra states that the tenant owns the email domain.

## Public address

`APP_URL` is used for OAuth callbacks, email links and the API addresses the instance advertises. It is reduced to its origin at boot: no path, query or credentials.

Changing its origin on a running instance flags the connections registered through `INTEGRATION_OAUTH_CIMD`. Their owners must reconnect.

`TRUSTED_ORIGINS` adds origins to `APP_URL`'s own, which needs no entry. They are used for:

- cross-origin requests with cookies (CORS);
- Better Auth's trusted origins;
- the `?redirect=` addresses accepted after sign-in;
- the `Origin` check of the MCP endpoints, which answer 403 to a cookie request from any other origin. A request with a token or an API key is not checked.

Write each one as a browser sends it, with no trailing slash. Add one only for another web app, such as a separate front end or a Vite development server.

## Client IP behind a proxy

Per-IP rate limits depend on `TRUST_PROXY`.

- Count only the proxies that add to `X-Forwarded-For`. A load balancer that only terminates TLS at layer 4 adds nothing.
- A count higher than the real one lets callers fake their address.
- A header shorter than the count, or holding something that is not an IP address, is ignored, and the connecting address is used.
- With `NODE_ENV=production` and an `APP_URL` that is not plain-HTTP loopback, `false` refuses to boot.

## Run and chat capacity

`RUN_LOOP_MAX_CONCURRENCY` limits the runs one API process drives at once. A run over the limit is not refused. It stays `pending` and waits its turn. It fails if it has waited longer than `RUN_BOOT_DEADLINE_SECONDS`. It can be cancelled while waiting.

`CHAT_PI_MAX_CONCURRENCY` is a separate limit for chat turns, so many schedules cannot starve the chat.

- A turn over the limit gets a 429.
- A turn woken by a finished run leaves the last slot free for a message, unless the limit is 1.
- The default of 6 is cautious. Boot warns when the variable is absent. An invalid value fails boot.

Each run and chat turn keeps a model stream open. Set `BUN_CONFIG_MAX_HTTP_REQUESTS` well above the sum of both limits; Bun accepts up to 65535. The shipped compose files set 1024.

## LLM proxy

`max_request_bytes` of `LLM_PROXY_LIMITS` also caps the internal proxy that platform runs use, which `API_BODY_LIMIT_BYTES` does not cover. `rate_per_min` applies to the public proxy only.

`LLM_PROXY_FIRST_RESPONSE_TIMEOUT_MS` covers the time until the provider sends response headers, on streamed calls. Past it the caller gets `504 upstream_timeout`. A call that is not streamed has a fixed 600 s limit instead.

`LLM_PROXY_STREAM_IDLE_TIMEOUT_MS` covers silence between two chunks. Past it the stream ends early without an error, so the client sees a truncated answer. Only the server log records the timeout, and that call's usage is usually not counted. Models that think for a long time can be silent for 15 to 45 s.

Both are read once per process: restart to change them.

## System model keys

A `SYSTEM_PROVIDER_KEYS` entry holds a provider's credentials and its list of models. See `docs/architecture/MODEL_ALIASES.md`.

A model entry may set `"aliased": true`. Its `id` becomes the public name, and the real model, provider and address stay on the server. It must then have a `"label"`. A wrong alias is skipped and logged.

Boot fails, naming the entry, when:

- the `modelId` is not one the provider offers (`openai-compatible`, `anthropic-compatible` and OpenRouter take any id);
- the provider does not speak an API the LLM proxy serves (`openai-completions`, `openai-responses`, `anthropic-messages`, `mistral-conversations`, `google-generative-ai`);
- a key or model `id` looks like a UUID.

## Shared OAuth clients

Each `SYSTEM_INTEGRATIONS` entry is `{ "id", "clients": [{ "id", "auth_key", "client_id", "client_secret"? }] }`, with at least one client.

- An entry activates nothing. An administrator adopts a client when registering an OAuth client for the integration ("Client provided by the platform").
- Removing a client from the list makes connections made with it ask to be reconnected.
- All adopting organizations share one quota at the provider, and its consent screen shows the platform's name. Prefer a client per organization for providers with strict quotas.
- `client_secret` is required, unless the client declares `token_endpoint_auth_method: "none"`, which must then have none.
- A wrong entry, a duplicate id or an entry without a client stops the boot. The message names the entry and redacts secrets.

## Client registration with remote MCP servers

This applies to an integration whose OAuth client is created automatically (a remote MCP server, `token_endpoint_auth_method: none`).

- `on`: the instance identifies itself with a Client ID Metadata Document, at `<APP_URL>/oauth/client-metadata/…`. This needs an authorization server that supports it, and an `APP_URL` on HTTPS that the server can reach from the Internet. Otherwise the platform uses dynamic client registration.
- `off`: always dynamic registration. Use it when providers cannot fetch your instance, or refuse the document.

A change applies to new connections and reconnections only.

## Failing connections

A connection is marked `needs_reconnection` after `INTEGRATION_REFRESH_MAX_FAILURES` temporary refresh failures (network or 5xx) in a row, and only once its token has been expired longer than `INTEGRATION_REFRESH_GRACE_SECONDS`. A successful refresh resets the count. A background job retries an idle connection once a day at most.

A connection that cannot refresh (API key, basic, custom, or OAuth 2 without a refresh client) counts 401 answers from the service instead. A 2xx answer resets the count, except on an OAuth 2 connection.

- An OAuth 2 connection with no refresh token is flagged on its first 401.
- A flagged OAuth 2 connection is cleared only by reconnecting.
- The same rule applies to an organization's own model provider API key, where Google's 400 `API_KEY_INVALID` counts as a 401.

## Package signatures

`AFPS_SIGNATURE_POLICY` applies to stored packages loaded to run: the agent, its skills and the integrations that start a local server. Viewing, forking, exporting and importing are not checked. Built-in packages are exempt.

- `off`: no check.
- `warn`: an invalid signature logs a warning. Nothing is refused.
- `required`: unsigned, invalid or unreadable packages are refused.

The policy in force and the number of trusted keys are logged at boot.

## Sandbox

`SANDBOX_ADAPTER` has no default. Without it the instance has no sandbox: an agent with no local source still runs, inside the platform process. A run that needs a sandbox is refused, naming this variable. That is an agent that declares `@appstrate/sandbox` or another integration with `source.kind: "local"`, or a connect run that needs a sidecar.

- No backend runs model-written commands without isolation.
- The `firecracker` backend needs the `firecracker` module in `MODULES`, and the two `FIRECRACKER_RUNNER_*` variables.
- An unknown value stops the boot and lists the available backends.
- `appstrate install` writes `docker` on tiers 1 to 3, and on tier 0 only with `--sandbox-adapter docker`.

`SANDBOX_EGRESS=closed` cuts the sandbox from the Internet: HTTP, DNS and package registries fail. The agent's integrations still reach their services. It is independent of `PROXY_URL`. Under `closed`, a remote run of an agent with a sandboxed integration is refused (409 `sandbox_egress_unenforceable`).

## Firecracker runner

Both variables are needed when `SANDBOX_ADAPTER=firecracker`. See `docs/architecture/FIRECRACKER.md`.

- A missing value does not stop the boot. `/health` reports `checks.agents: degraded` and every run fails.
- A plain `http://` address that is not loopback is refused on first use, because the link carries credentials.
- The token must be the same on both sides. `appstrate doctor` reports a mismatch as `unauthorized`.
- `appstrate install` and `appstrate runner install` create the token and keep it on upgrades.

Every other `FIRECRACKER_*` variable is read by the daemon.

## Image versions

`SIDECAR_IMAGE` and `RUNNER_IMAGE_PI` must carry the same tag. When both tags and the platform's `APP_VERSION` are release versions, all three must be equal, or boot fails.

The platform is left out of the comparison when it has no release version (a run from source), or when an image is pinned by digest or by an alias tag (`latest`, `1.0`, `sha-<sha>`). On Docker, a warning is logged when the two images come from different builds. `bun run docker:build:runtime` builds both from one revision.

The other `RUNNER_IMAGE_*` defaults only work on a host that built those images. Set them to registry references in production.

## MCP tool timeout

`APPSTRATE_MCP_TOOL_TIMEOUT_MS` defaults to the MCP SDK's value. It applies to the calls the sidecar makes to integrations, not to the agent's commands in the sandbox.

For a call that reports progress, it is the longest silence allowed, and the call is capped at 1 hour and by the run's deadline. For other calls, it is the longest the call may last. Raise it for MCP servers that are slow on their first call.

## Tool result cap

`TOOL_RESULT_BYTE_LIMIT` applies to what a local `appstrate run` reports. What is cut cannot be recovered from the transcript. A value that is not a positive integer stops the run. It does not change the CLI's `-v` output. Runs hosted by the platform keep up to 512 KiB per transcript entry.

## Outbound proxy

`PROXY_URL` is one proxy for the whole instance (Preview). No organization, agent or run can choose another or skip it.

- Only `http://` is accepted: no `https://`, `socks`, path or query. The password travels unencrypted to the proxy.
- An invalid value stops the boot. An empty value means no proxy.
- It covers the `api_call` and `api_upload` requests of platform runs, and the traffic of the `@appstrate/sandbox` runner. A proxy failure fails the request; there is no direct retry.

It does not cover everything. Other local runners connect directly. Model calls, remote MCP servers and the platform's other requests follow `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` of the platform's environment. An `api_call` is sent by the platform, so keep the hosts your runs call out of `NO_PROXY`. See `docs/architecture/SIDECAR.md`, "Upstream egress proxy".

## Uploads to S3

With `S3_PUBLIC_ENDPOINT` unset, upload addresses point at `APP_URL` and the platform streams the bytes to the bucket.

Set it to let browsers upload straight to the bucket. It must be public, serve the S3 API at the domain root, and allow the upload headers in its CORS rules, `If-None-Match` included. This takes upload traffic off the platform.

## Preview domain

Point a second domain at the same server and set it as `USERCONTENT_URL`: previews then get their own cookies, storage and browser process. It must use HTTPS in production.

Agent HTML is only ever run inside a sandboxed frame of the dashboard. Opening a preview address directly shows the source. The separate domain is an extra layer of defence. See `docs/architecture/FILES.md`, "Preview security".

## Rotating `CONNECTION_ENCRYPTION_KEY`

A ciphertext names the key that wrote it (`v1:<kid>:…`) and is never rewritten on its own, so a
retired key stays in `CONNECTION_ENCRYPTION_KEYS` until something re-encrypts what it wrote:

1. Generate the new key (`openssl rand -base64 32`) and pick a new kid.
2. Set `CONNECTION_ENCRYPTION_KEY` to the new key, `CONNECTION_ENCRYPTION_KEY_ID` to its kid, and add
   the old pair to `CONNECTION_ENCRYPTION_KEYS` (`{"k1":"<old key>"}`). Deploy, and wait until no
   process runs the old env: from then on every write uses the new kid and the old one only decrypts.
3. With that env, run `bun scripts/rekey-encrypted-columns.ts --apply`: it
   re-encrypts, under the active kid, every ciphertext the retired kids wrote.
4. Run it again without `--apply`: its per-kid inventory must show nothing under the old kid, and it
   exits 0.
5. Remove the old kid from `CONNECTION_ENCRYPTION_KEYS` and deploy. Too early, the boot refuses:
   it names each kid still in the database that the keyring lacks.

The dry run also says, per kid, whether a sample opens with the configured key:
`SAMPLE DOES NOT OPEN` means a key replaced under an unchanged id (restore the original one) or a
group whose sampled rows are corrupted. A rollback to the env from before step 2 refuses the boot
once rows exist under the new kid, by design. A key that is truly lost cannot be restored: the rows under its kid are unreadable for
good.

Delete them (the connection, OAuth client, model credential or SMTP/social config is
then reconnected or re-entered; a run's sink secret stops counting once the sink is closed or
expired) until the dry run of step 4 shows no `UNKNOWN` line.

The credential-proxy cookie jars in Redis are not rewritten: they expire with their session, and one
still under a dropped kid reads as an empty jar.

## `EGRESS_ALLOW_INTERNAL_HOSTS`: full semantics

Opt-in, comma-separated hostnames the operator explicitly trusts on private/internal addresses. Exempts **only** the SSRF host blocklist, never the redirect discipline, across every platform egress site that consults it: OAuth token exchange/refresh/discovery, LLM upstream `baseUrl`, org model tests, and remote MCP servers (spawn validation allows plain `http://` for these hosts).

The value is forwarded to the sidecar under the same name at launch, where it exempts only a host an integration's declared `authorized_uris` names literally, for a local runner, only on the ports those entries name and never loopback (the rule: `docs/architecture/SIDECAR.md`, "Internal hosts" and "Runner egress allowlist"). Any organization whose integration names a listed host reaches it, a runner over raw TCP: on a multi-tenant instance, list only hosts every organization may reach, `host.docker.internal` included (it is not loopback).

Under `SANDBOX_ADAPTER=firecracker`, guest sidecars take the list from the `appstrate-runner` daemon's own environment, not from the platform's: set the same `EGRESS_ALLOW_INTERNAL_HOSTS=…` on the runner host in a systemd drop-in of `appstrate-runner` (`Environment=` line, then restart), never in `/etc/appstrate-runner/env`, which `appstrate runner install` re-renders (procedure: `docs/architecture/FIRECRACKER.md` → Env vars); the daemon refuses to start on a malformed list.

There, the runner host's `FIRECRACKER_EGRESS_DENY_CIDRS` drops private and link-local ranges by default, so a listed private host stays unreachable from a run until that list is narrowed.

**Models on a private address.** The platform itself calls the model of an API-key credential, so a local model (Ollama, a vLLM on your network) needs its host listed here.

- The host must resolve and be reachable from the API process. `localhost` there is the API's own loopback.
- Without the entry, the run fails. A host that is visibly private (a private or loopback address, `localhost`, `host.docker.internal`) is refused before the run starts, naming this variable. Any other fails on its first model call.

Redirect chains are checked per hop: a trusted host redirecting to a second internal host requires that host to be listed too, and a cross-host redirect still strips credentials and the request body (on an `api_call`, unless the integration's `authorized_uris` names that origin). Unset ⇒ every internal host stays blocked (the secure default).

**Entry grammar.** Entries are trimmed and lowercased; empty entries (`a,,b`, a trailing comma) are ignored. Boot accepts an entry only when it is a bare hostname or dotted IPv4 address: spelled with `a-z`, `0-9`, `.`, `_` and `-`, and already the hostname a URL normalises it to. Anything else, a port, scheme, path, `*`, `@`, whitespace, a trailing dot, an IPv6 literal, a non-ASCII name (write its punycode), `127.1` or `999.1.1.1`, refuses boot with one error naming the entry. `KeyCloak.Internal` is accepted as `keycloak.internal`.

**Matching** is exact: the lowercased hostname of the target URL must equal a listed entry, and the port is never part of the match. With `keycloak.internal` listed, `https://KEYCLOAK.internal:8443/x` is exempt; `https://sub.keycloak.internal/` and `https://keycloak.internal./` are not.

## Unread keys

At boot, before migrations, the API logs one `warn` line naming every environment variable that is set to a non-empty value, that this version does not read, and whose namespace is one the platform reads. Nothing is logged when there are none. Implementation: `warnOnUnreadEnvKeys` (`apps/api/src/lib/unread-env-keys.ts`), over the read set of `platformReadEnvKeys` (`apps/api/src/lib/platform-env-keys.ts`).

- **Read keys** `READ` = the keys of the `@appstrate/env` schema, `SIDECAR_OPERATOR_ENV_KEYS`, and the keys a package reads directly outside the schema (`DIRECT_READ_ENV_KEYS`: `AUTH_FAST_TEST_HASH`).
- **Infra keys** `INFRA_ENV_KEYS` (`packages/env/src/env-key-inventory.ts`) are the compose and sibling-container keys the platform never reads. They are never reported and do not define a namespace: Coolify injects the resource env into every container, so `POSTGRES_DB`, `AWS_REGION` or `MINIO_BROWSER` beside them is not reported either.
- **Namespace** of a key is the text before its first `_`, or the whole key when it has none.
- **Platform namespaces** = `PLATFORM_ENV_NAMESPACES` (`packages/env/src/env-key-inventory.ts`), a declared list, not derived from `READ`: removing the last key of a namespace (`OAUTH_*`) must not make its leftovers silent. A test fails when a schema or sidecar key sits under an undeclared namespace, so a new family is declared with its first key; a namespace is never deleted because its keys are gone. A key is reported when it matches `^[A-Z][A-Z0-9_]*$`, is in neither `READ` nor `INFRA_ENV_KEYS`, and its namespace is in the list. A compose `${VAR:-}` left empty counts as unset.
- **Foreign namespaces**, absent from the list and never reported:
  - `NODE`: the Node/Bun runtime (`NODE_OPTIONS`, `NODE_EXTRA_CA_CERTS`).
  - `GIT`: git's own environment.
- Module namespaces (`STRIPE_`, `EE_`, `OTEL_`, `CHAT_`, `FIRECRACKER_`) and `PATH`, `HOME`, `HOSTNAME`, `TERM`, `BUN_*` are outside the platform namespaces and are never reported.

**Limits**

- A typo under a foreign namespace (`NODE_ENV`, `GIT_SHA`) is not reported.
- A retired name whose namespace no current key shares is not reported.
- A typo under a namespace only infra keys use (`POSTGRES_`, `MINIO_`, `AWS_`) is not reported.
- A third-party variable under a platform namespace is reported although the platform does not read it, for example a `PI_*` knob of the in-process Pi library or `GOOGLE_APPLICATION_CREDENTIALS`. A shell's `GITHUB_TOKEN`, or the `GITHUB_*` and `RUNNER_*` variables of a GitHub Actions job, are the same case; in CI the e2e suite starts its API without the runner's (`e2e/playwright.config.ts`). For `DOCKER_HOST` the report is correct: the platform reads `DOCKER_SOCKET`.
