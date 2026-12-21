// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import { createEnvGetter } from "@appstrate/core/env";
import { SANDBOX_EGRESS_MODES } from "@appstrate/core/sandbox-egress";
import {
  findRuntimeImageTagMismatch,
  type RuntimeImageTagMismatch,
} from "@appstrate/core/image-ref";
import { parseEgressAllowInternalHosts } from "@appstrate/afps-shared/ssrf";
import { parseUpstreamProxyUrl } from "@appstrate/afps-shared/upstream-proxy";

// Boolean-from-string env transform: `"true"`/`"1"` (case-insensitive) → true,
// anything else → false. Shared by every on/off flag so the parse semantics
// stay identical across the schema.
const boolEnv = (defaultValue: "true" | "false") =>
  z
    .string()
    .default(defaultValue)
    .transform((s) => s.toLowerCase() === "true" || s === "1");

// JSON-from-string env transform: parses a JSON-valued env var, failing fast
// at boot with a clear Zod issue (path = the variable name) instead of a raw
// `SyntaxError` bubbling out of `getEnv()`. Empty string == unset (compose's
// `${VAR:-}` pattern) → falls back to the schema default so the parse always
// has valid JSON to work with. Callers pin the parsed shape via the type
// argument (the value is still validated loosely here; strict shape checks
// happen downstream in the API layer where each var is consumed).
const jsonEnv = <T>(defaultValue: string) =>
  z
    .string()
    .default(defaultValue)
    .transform((s, ctx): T => {
      const raw = s === "" ? defaultValue : s;
      try {
        return JSON.parse(raw) as T;
      } catch {
        ctx.addIssue({ code: "custom", message: "must be valid JSON" });
        return z.NEVER;
      }
    });

// Production-hardening gate for operator-facing base URLs: `https://` is
// mandatory once `NODE_ENV=production`, with `http://localhost` / `127.0.0.1`
// exempt (a production build behind a local reverse proxy that terminates TLS
// is a legitimate self-host layout). Shared by every such URL so they hold the
// SAME standard instead of each inventing its own.
const isProductionSafeUrl = (v: string): boolean =>
  v.startsWith("https://") || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(v);

// True when a base URL can only be reached through a reverse proxy: the
// platform terminates no TLS of its own, so `https://` means something in
// front does, and a non-loopback host means the request crossed the network
// to arrive. The one layout that reaches the platform directly is plain-http
// loopback — the same carve-out `isProductionSafeUrl` grants.
const servedThroughReverseProxy = (v: string): boolean =>
  !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(v);

// Whether `TRUST_PROXY` trusts at least one forwarded hop, matching how
// `apps/api/src/lib/client-ip.ts` parses it: `"false"` and `"0"` both leave
// `X-Forwarded-For` ignored, `"true"` means one hop, `"N"` means N.
const trustsForwardedChain = (v: string): boolean => v !== "false" && Number(v) !== 0;

// Host of an absolute URL (lowercased by the URL parser, port and path
// stripped), or null when the value does not parse. Refinements compare parsed
// hosts rather than raw strings — `https://a.example.com` and
// `https://a.example.com/` are the same host — and must never throw.
const urlHost = (v: string): string | null => {
  try {
    return new URL(v).hostname;
  } catch {
    return null;
  }
};

// Boot error for a runtime-image version trio that disagrees. Built here rather
// than in `@appstrate/core/image-ref` because the wording is operator-facing
// boot copy, like every other message in this file; core owns the rule and
// reports only what it compared.
//
// The message has to answer three questions the operator cannot answer from a
// failed run: what each of the three currently claims, which one stands apart,
// and what to set: both images pinned to the PLATFORM's version, which the
// shipped compose files already derive from one `APPSTRATE_VERSION`.
const describeRuntimeImageMismatch = (m: RuntimeImageTagMismatch): string => {
  const observed = [
    ...(m.platformVersion ? [`platform build ${m.platformVersion}`] : []),
    `SIDECAR_IMAGE tag ${m.sidecarTag}`,
    `RUNNER_IMAGE_PI tag ${m.runnerTag}`,
  ].join(", ");

  const outOfStep =
    m.oddOneOut === "platform"
      ? "the platform — SIDECAR_IMAGE and RUNNER_IMAGE_PI agree with each other but not with the build they are launched by, so BOTH images have to move"
      : m.oddOneOut === "sidecar"
        ? "SIDECAR_IMAGE"
        : m.oddOneOut === "runner"
          ? "RUNNER_IMAGE_PI"
          : m.platformVersion
            ? "all three — no two of them agree"
            : "SIDECAR_IMAGE and RUNNER_IMAGE_PI, which disagree with each other";

  return (
    "The platform, SIDECAR_IMAGE and RUNNER_IMAGE_PI must all carry the same version — the platform drives the sidecar's control port, the sidecar starts the pi runner and speaks MCP to it, and the sandbox server the runner executes ships with the platform and imports the SDK the runner image carries; all of it changes in the same commit. A trio that disagrees boots fine and then fails runs with an error naming none of the three. " +
    `Observed: ${observed}. Out of step: ${outOfStep}. ` +
    "Pin both image refs to the platform's own version — the shipped docker-compose derives the platform image and both runtime images from a single ${APPSTRATE_VERSION}, which is the layout to copy — or rebuild both locally (`bun run docker:build:runtime`) and run the platform from source. " +
    "Exempt, deliberately: a digest-pinned ref (either half — a digest identifies an image by content, there is no version to compare), and any value that is not a release version — a platform with no release identity (a source run, an image built without APP_VERSION), or images pinned to one of the alias tag families the release publishes alongside the version (`latest`, `1.0`, `sha-<sha>`). In those the platform drops out of the comparison and the two images are still checked against each other."
  );
};

// ─── Schema ──────────────────────────────────────────────────
//
// MAINTAINER NOTE: this Zod schema is the single source of truth for env
// defaults. When adding or changing a `.default(...)` value below, mirror
// the entry in `scripts/verify-compose-defaults.ts:CODE_DEFAULTS` so the
// compose-drift guard can still detect duplicated/stale YAML defaults
// (a `MODULES` default drifting in compose vs. schema ships a self-host
// with zero model providers). The script's
// hand-maintained table is intentional: Zod defaults are entangled with
// transforms/refinements that don't extract cleanly via static analysis.

export const envSchema = z
  .object({
    // Node environment — gates production-only invariants (e.g. APP_URL https)
    NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
    // Deployed build identity — stamped into the image at build time
    // (Dockerfile ARG → ENV, fed by the release workflow). Surfaced read-only
    // via /health and the SPA footer so operators can see which build is live.
    // Absent in dev/source runs → the UI falls back to "dev".
    APP_VERSION: z.string().optional(),
    // Short git SHA of the build commit (companion to APP_VERSION).
    GIT_SHA: z.string().optional(),
    // Trust proxy hops: "false" (default, ignore XFF) | "true" (=1) | "N" (N trusted hops)
    TRUST_PROXY: z
      .string()
      .default("false")
      .refine((v) => v === "false" || v === "true" || (/^\d+$/.test(v) && Number(v) >= 0), {
        message: "TRUST_PROXY must be 'false', 'true', or a non-negative integer",
      }),
    // Database (optional — falls back to PGlite embedded Postgres when absent)
    DATABASE_URL: z.string().optional(),
    // What boot does with the core migrations: `apply` runs them, `verify` refuses to start
    // while any is pending (a separate migrate step owns them). `verify` needs DATABASE_URL.
    MIGRATIONS_ON_BOOT: z.enum(["apply", "verify"]).default("apply"),
    // PGlite data directory (used when DATABASE_URL is absent)
    PGLITE_DATA_DIR: z.string().default("./data/pglite"),
    BETTER_AUTH_SECRET: z.string().min(1, "BETTER_AUTH_SECRET is required"),
    /** Auth secret keyring `<version>:<secret>[,…]`, current first; see docs/ENV.md. */
    BETTER_AUTH_SECRETS: z
      .string()
      .optional()
      .transform((raw, ctx) => {
        if (raw === undefined) return undefined;
        const secrets: { version: number; value: string }[] = [];
        const seen = new Set<number>();
        for (const [i, entry] of raw.split(",").entries()) {
          const match = /^(\d+):(.+)$/s.exec(entry.trim());
          const value = match?.[2]?.trim();
          const version = Number(match?.[1]);
          if (!match || !value || !Number.isSafeInteger(version)) {
            ctx.addIssue({
              code: "custom",
              message: `BETTER_AUTH_SECRETS entry #${i + 1} must be "<version>:<secret>" (version a non-negative safe integer, secret non-empty)`,
            });
            return z.NEVER;
          }
          if (seen.has(version)) {
            ctx.addIssue({
              code: "custom",
              message: `BETTER_AUTH_SECRETS has duplicate version ${version}`,
            });
            return z.NEVER;
          }
          seen.add(version);
          secrets.push({ version, value });
        }
        return secrets;
      }),
    // Dedicated HMAC secret for FS upload-sink tokens. Separate from
    // BETTER_AUTH_SECRET so the two can be rotated independently and a
    // compromise of one does not affect the other.
    //
    // Comma-separated keyring for online rotation (single value = keyring of
    // one): the FIRST key signs new tokens, ALL keys verify, so rotation does
    // not invalidate in-flight upload URLs. Rotation pattern: prepend the new
    // key + restart, wait out the longest token TTL, drop the old key +
    // restart. Each key must be ≥16 chars (and thus comma-free).
    UPLOAD_SIGNING_SECRET: z
      .string()
      .min(1, "UPLOAD_SIGNING_SECRET is required")
      .refine((v) => v.split(",").every((k) => k.length >= 16), {
        message: "UPLOAD_SIGNING_SECRET: each comma-separated key must be at least 16 chars",
      }),
    // Dedicated HMAC secret for hosted-connect-portal session tokens
    // — short-lived capability tokens that gate the unified integration
    // connect flow. Required: the hosted portal is the primary UI surface for
    // connecting integrations, so a deployment without this secret would boot
    // "successfully" with its main connect button dead. The
    // installer generates it, upgrades backfill it via `mergeEnv`, and the
    // self-hosting compose templates loud-fail without it. Same comma-separated
    // keyring rotation as the upload secret; each key ≥16 chars. Keep separate
    // from BETTER_AUTH_SECRET / the upload secret so each can rotate
    // independently.
    CONNECT_SESSION_SECRET: z
      .string()
      .min(1, "CONNECT_SESSION_SECRET is required")
      .refine((v) => v.split(",").every((k) => k.length >= 16), {
        message: "CONNECT_SESSION_SECRET: each comma-separated key must be at least 16 chars",
      }),
    // TTL for hosted-connect-portal session tokens, in milliseconds. Short by
    // design — a connect token is a one-shot capability, not a session.
    CONNECT_SESSION_TTL_MS: z.coerce.number().int().positive().default(600_000),
    // S3 storage (optional — falls back to filesystem when S3_BUCKET is absent)
    S3_BUCKET: z.string().optional(),
    S3_REGION: z.string().optional(),
    S3_ENDPOINT: z.string().optional(),
    // Public-facing S3 endpoint used only for presigned URLs served to browsers.
    // Falls back to S3_ENDPOINT when unset. Set this when S3_ENDPOINT points at
    // an internal Docker hostname unreachable from the browser (e.g. MinIO).
    S3_PUBLIC_ENDPOINT: z.string().optional(),
    // Filesystem storage path (used when S3_BUCKET is absent)
    FS_STORAGE_PATH: z.string().default("./data/storage"),

    // Connect
    CONNECTION_ENCRYPTION_KEY: z
      .string()
      .min(1, "CONNECTION_ENCRYPTION_KEY is required")
      .refine((val) => Buffer.from(val, "base64").length === 32, {
        message: "CONNECTION_ENCRYPTION_KEY must be 32 bytes (256-bit) base64-encoded",
      }),
    // Active key id embedded in newly-encrypted credential blobs (v1 envelope).
    // Stable across deploys — change only when promoting a freshly-rotated key.
    // Must match /^[A-Za-z0-9_-]{1,32}$/.
    CONNECTION_ENCRYPTION_KEY_ID: z
      .string()
      .default("k1")
      .refine((v) => /^[A-Za-z0-9_-]{1,32}$/.test(v), {
        message: "CONNECTION_ENCRYPTION_KEY_ID must match /^[A-Za-z0-9_-]{1,32}$/",
      }),
    // Retired keys held for decrypt-only during a rotation window. JSON map of
    // kid → base64-encoded 32-byte key. Exclude the active kid (validated at boot).
    // Empty map disables the retired keyring.
    //
    // Validated as `Record<string, string>` AT BOOT — a non-string value or
    // JSON parse error fails fast with a clear Zod issue path, rather than
    // surfacing inside `loadKeyring()` as a `Buffer.from(b64, "base64")`
    // length mismatch hours later. The kid format itself is validated by
    // `loadKeyring()` against the same `KID_PATTERN` used for envelopes.
    CONNECTION_ENCRYPTION_KEYS: z
      .string()
      .default("{}")
      .transform((s, ctx) => {
        try {
          return JSON.parse(s) as unknown;
        } catch {
          ctx.addIssue({
            code: "custom",
            message: "CONNECTION_ENCRYPTION_KEYS must be valid JSON",
          });
          return z.NEVER;
        }
      })
      .pipe(z.record(z.string(), z.string())),
    SYSTEM_PROVIDER_KEYS: jsonEnv<unknown[]>("[]"),
    // The live model catalog's channel (`docs/ENV.md`). `off` disables the read:
    // an empty value is unset before this schema sees it, so it means the default.
    MODEL_CATALOG_URL: z
      .union([z.literal("off"), z.url({ protocol: /^https?$/ })])
      .default("https://get.appstrate.dev/model-catalog"),
    // Shared OAuth clients the deployment offers for integration auths (e.g. its
    // verified Google app). An entry activates nothing and is no connect fallback:
    // an administrator adopts a client per organization or space.
    // Shape: [{ id, clients: [{ id, auth_key, client_id, client_secret? }] }],
    // `clients` non-empty; validated by `integration-client-registry.ts` at boot.
    SYSTEM_INTEGRATIONS: jsonEnv<unknown[]>("[]"),

    // OIDC instance clients — declarative provisioning of satellite OAuth
    // clients (admin dashboards, second-party web apps). Parsed loosely
    // here; the oidc module applies a strict Zod schema at boot. See
    // `apps/api/src/modules/oidc/services/instance-client-sync.ts`.
    OIDC_INSTANCE_CLIENTS: jsonEnv<unknown[]>("[]"),

    // Platform-wide run limits (applied to EVERY run — classic + inline).
    // Empty object means defaults apply. Validated strictly inside the API
    // layer (apps/api/src/services/run-limits.ts); defaults are designed to
    // be non-breaking for existing deployments.
    PLATFORM_RUN_LIMITS: jsonEnv<Record<string, unknown>>("{}"),

    // Inline-run specific limits (caps on manifest size, skills/tools count,
    // authorized URIs, retention). Shape: `apps/api/src/services/run-limits.ts`.
    INLINE_RUN_LIMITS: jsonEnv<Record<string, unknown>>("{}"),

    // Days a row of the integration call journal (`connection_calls`) is kept before the daily
    // sweep deletes it. The cap (ten years) keeps the cutoff a valid date.
    CONNECTION_CALLS_RETENTION_DAYS: z.coerce.number().int().positive().max(3650).default(90),

    // LLM proxy limits — caps on `/api/llm-proxy/*` (per-call rate, body size).
    // Empty object means defaults apply. Validated strictly at boot via
    // `apps/api/src/services/proxy-limits.ts`; unknown keys fail-fast.
    LLM_PROXY_LIMITS: jsonEnv<Record<string, unknown>>("{}"),

    // Credential proxy limits — caps on `/api/credential-proxy/proxy`
    // (per-call rate, request/response body size, cookie-jar TTL). Same
    // strict-Zod validation as LLM_PROXY_LIMITS.
    CREDENTIAL_PROXY_LIMITS: jsonEnv<Record<string, unknown>>("{}"),

    // Unified runner protocol — governs the event-ingestion surface shared
    // by platform containers and remote CLIs. Shape:
    // `apps/api/src/services/run-event-ingestion.ts`.
    //
    // Default sink TTL when the caller does not request one (remote CLI) or
    // cannot (platform container boot env). 2h is comfortably above the
    // platform timeout ceiling.
    REMOTE_RUN_SINK_DEFAULT_TTL_SECONDS: z.coerce.number().int().positive().default(7200),
    // Hard ceiling — any caller-requested TTL is clamped to this.
    REMOTE_RUN_SINK_MAX_TTL_SECONDS: z.coerce.number().int().positive().default(86400),
    // Per-run event-route rate limit. Parsed at route-build time, changes
    // require a reboot. Empty object means defaults apply.
    REMOTE_RUN_EVENT_LIMITS: jsonEnv<Record<string, unknown>>("{}"),
    // Redis dedup window for webhook-id replay detection. MUST exceed the
    // Standard Webhooks timestamp tolerance (5 min) so a replayed event
    // cannot slip through after its cache entry expires.
    REMOTE_RUN_REPLAY_WINDOW_SECONDS: z.coerce.number().int().positive().default(600),
    // Out-of-order event buffer flush window. Events with non-contiguous
    // sequence numbers wait up to this long for the gap to fill; terminal
    // events (run.success/failed/timeout/cancelled) flush immediately
    // regardless of gaps.
    REMOTE_RUN_BUFFER_FLUSH_MS: z.coerce.number().int().positive().default(5000),
    // Fallback DB-poll cadence for `GET /runs/:id?wait=` long-polls — the
    // safety net when the realtime NOTIFY path doesn't deliver. Tuning
    // knob only; the test preload shrinks it to 50ms so route tests don't
    // pay a real 2s tick per wakeup.
    RUN_WAIT_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(2000),

    // Standard Webhooks `webhook-timestamp` tolerance window (seconds).
    // Inbound run-event signatures with a timestamp drifting more than
    // this from the server clock are rejected. The Standard Webhooks
    // recommendation is 5 minutes (300s) — exposed here so hardened-clock
    // environments can tighten and lossy CI receivers can loosen.
    //
    // Default 300s; floor enforced by the runtime verifier (`verify()`
    // in `@appstrate/afps-runtime/events`). Must stay strictly less than
    // REMOTE_RUN_REPLAY_WINDOW_SECONDS or a replayed event could slip
    // past the dedup cache between expiries.
    WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),

    // Runner liveness — the stall watchdog and the runner-side keep-alive
    // form a single unified detection path across every runner topology
    // (platform container, remote CLI, GitHub Action, …). See
    // apps/api/src/services/run-watchdog.ts.
    //
    // Runner emits an implicit heartbeat on every event POST plus an
    // explicit /sink/extend on idle; the watchdog sweeps any open-sink
    // row whose last heartbeat slipped past STALL_THRESHOLD.
    //
    // The watchdog is the *backstop* — cooperative shutdown (Ctrl-C /
    // SIGTERM in the CLI, container exit synthesis on the platform)
    // sends an explicit finalize POST so the run terminates instantly.
    // The threshold only matters for hard crashes (kill -9, OOM,
    // network partition) where the runner can never speak again. 60s
    // strikes a compromise: short enough that the user notices quickly,
    // long enough that a single dropped heartbeat doesn't trip the wire.
    //
    // Ratio rule-of-thumb: stall_threshold ≥ 3 × heartbeat_interval
    // (industry consensus: Temporal, Sidekiq, BullMQ, AWS Builders'
    // Library) so a single dropped ping never trips the watchdog. Current
    // defaults: 60 / 15 = 4×.
    RUN_HEARTBEAT_INTERVAL_SECONDS: z.coerce.number().int().positive().default(15),
    RUN_STALL_THRESHOLD_SECONDS: z.coerce.number().int().positive().default(60),
    RUN_WATCHDOG_INTERVAL_SECONDS: z.coerce.number().int().positive().default(15),

    // Startup-phase ceiling, the second half of the split above. The stall
    // threshold answers "the runner went quiet"; this answers "the runner
    // never showed up". They are different questions with different budgets:
    // provisioning legitimately takes tens of seconds (image pull on a cold
    // host, boundary create, container boot) and no runner exists yet to
    // heartbeat, so the platform attests liveness on its behalf during that
    // window. This is the ceiling on that attestation — past it the run is
    // failed with an accurate "never finished provisioning" error instead of
    // a misleading "runner stopped reporting".
    //
    // Same shape as a Kubernetes `startupProbe`: generous budget for the
    // boot window, aggressive `livenessProbe` (RUN_STALL_THRESHOLD_SECONDS)
    // once the workload reports. 300s absorbs a full cold image pull with
    // margin while still bounding a wedged provisioner.
    RUN_BOOT_DEADLINE_SECONDS: z.coerce.number().int().positive().default(300),

    // Ceiling on the run loops one platform process drives at once. A run past
    // it waits `pending` for a slot, bounded by RUN_BOOT_DEADLINE_SECONDS. The
    // chat's loops have their own ceiling (CHAT_PI_MAX_CONCURRENCY), so a burst
    // of schedules cannot starve the chat.
    RUN_LOOP_MAX_CONCURRENCY: z.coerce.number().int().positive().default(100),

    // Integration connection refresh-failure escalation. When an OAuth token
    // refresh fails *transiently* (not `invalid_grant`) this many times in a
    // row AND the token is already expired past the grace window below, the
    // connection is flipped to `needsReconnection` so the run preflight catches
    // it early with an actionable "reconnect" cause instead of every scheduled
    // run dying opaquely at integration boot. The expiry gate prevents a
    // temporary upstream outage on a still-valid token from bricking the
    // connection — escalation requires the token to be genuinely dead. An auth
    // that cannot refresh counts upstream 401s against the same limit, with no
    // expiry gate and no reset short of a reconnect (cumulative, not a streak).
    // Grace is 3 days: the sweep retries an idle credential once a day (docs/ENV.md).
    // Model-provider credentials read the same two variables.
    INTEGRATION_REFRESH_MAX_FAILURES: z.coerce.number().int().positive().default(5),
    INTEGRATION_REFRESH_GRACE_SECONDS: z.coerce.number().int().nonnegative().default(259200),

    // How an auto-provisioned integration OAuth client (remote MCP, public
    // client) is acquired from an authorization server advertising
    // `client_id_metadata_document_supported`:
    //   - "on"  — this instance's Client ID Metadata Document, when `APP_URL`
    //             is public https (else DCR, as for a server without CIMD);
    //   - "off" — always RFC 7591 dynamic registration: for an instance whose
    //             `APP_URL` the authorization servers cannot fetch (internal
    //             hostname, split DNS, access proxy) or refuse.
    INTEGRATION_OAUTH_CIMD: z.enum(["on", "off"]).default("on"),

    // Modules (comma-separated specifiers). A run's LLM calls are made by Pi
    // in the platform process — retry is handled by the Pi SDK natively
    // (Retry-After honoring + jitter). The default set is the
    // built-in OSS modules ONLY. The two reference OAuth-subscription modules
    // — `@appstrate/module-codex` (ChatGPT/Codex) and
    // `@appstrate/module-claude-code` (Claude Pro/Max/Team) — are OPT-IN: a
    // personal subscription powering a product is an operator-owned grey-zone
    // (see docs/architecture/SUBSCRIPTION_COMPLIANCE.md), so the OSS default
    // ships neither. Append them to enable subscription providers.
    // `@appstrate/module-billing` (Stripe billing, credit quotas, usage
    // metering) is OPT-IN for a different reason: it needs PostgreSQL (it keeps
    // its `ee_*` tables in the platform database) plus the `STRIPE_*` variables,
    // which it reads straight from `process.env` (see docs/ENV.md).
    // `MODULES=none` boots with zero modules (the only sentinel — `""`
    // coalesces to unset, i.e. the default set, per the compose `${VAR:-}`
    // pattern).
    MODULES: z.string().default("oidc,webhooks,mcp,core-providers,@appstrate/module-chat"),
    // Boot policy when a loaded module declares an `@appstrate/core` range this
    // platform's `CORE_VERSION` does not satisfy:
    //   - `fail` (default) — refuse to boot, naming the module and both versions.
    //   - `warn` — log the mismatch and boot anyway. The escape hatch for an
    //     operator running a module that has not been republished against the
    //     core major this build ships; the risk it accepts is a stale module
    //     calling a platform service whose signature moved under it, which
    //     fails silently rather than loudly.
    MODULE_CONTRACT_ENFORCE: z.enum(["fail", "warn"]).default("fail"),

    // App
    APP_URL: z
      .string()
      .default("http://localhost:3000")
      .transform((value, ctx) => {
        let url: URL;
        try {
          url = new URL(value);
        } catch {
          ctx.addIssue({ code: "custom", message: "must be an absolute URL" });
          return z.NEVER;
        }
        if (url.protocol !== "http:" && url.protocol !== "https:") {
          ctx.addIssue({ code: "custom", message: "only http: and https: are supported" });
          return z.NEVER;
        }
        if (url.username || url.password) {
          ctx.addIssue({ code: "custom", message: "credentials are not supported" });
          return z.NEVER;
        }
        if (url.pathname !== "/" || url.search || url.hash) {
          ctx.addIssue({
            code: "custom",
            message: "must be an origin only (no path, query, or fragment)",
          });
          return z.NEVER;
        }
        return url.origin;
      }),
    // Origins trusted beyond `APP_URL`'s own, for three uses: CORS with
    // credentials, Better Auth's trusted origins, and the SPA's post-login
    // `?redirect=` allowlist. Unset or empty adds none: same-origin calls need
    // no CORS grant, Better Auth always trusts its own `baseURL`, and the
    // redirect allowlist always holds `APP_URL`.
    TRUSTED_ORIGINS: z
      .string()
      .default("")
      .transform((s) =>
        s
          .split(",")
          .map((o) => o.trim())
          .filter(Boolean),
      ),
    PORT: z.coerce.number().int().positive().default(3000),
    /**
     * `/api/llm-proxy/*` response cache mode. Opt-in — default `off` keeps
     * every API-key call hitting upstream verbatim.
     *
     *   - `off`     — cache layer skipped entirely.
     *   - `simple`  — exact-match request hashing; cache hit on byte-
     *                 identical body. Backed by Redis when `REDIS_URL` is
     *                 set, in-memory per-process otherwise.
     */
    LLM_PROXY_CACHE_MODE: z.enum(["off", "simple"]).default("off"),
    /**
     * Per-entry TTL (seconds) for cached `/api/llm-proxy/*` responses
     * when `LLM_PROXY_CACHE_MODE !== "off"`. Default 3600 (1h). Ignored
     * when cache is off.
     */
    LLM_PROXY_CACHE_MAX_AGE: z.coerce.number().int().nonnegative().default(3600),
    /**
     * Operator overrides for the two `/api/llm-proxy/*` upstream deadlines.
     * Unset → the compiled defaults in
     * `apps/api/src/services/llm-proxy/helpers.ts` (60 s to the response
     * HEADERS on a streaming call, 120 s of inter-chunk silence once it flows),
     * which are sized for hosted vendors. An `org_models` row may instead point
     * at a self-hosted `baseUrl` (Ollama / llama.cpp / vLLM) whose cold model
     * load blocks the headers — and sometimes the next chunk — far longer than
     * that. `optional()` rather than `default()` so the number lives in exactly
     * one place: the sidecar's twin knobs share the same idle default from
     * `@appstrate/connect/proxy-primitives`, which cannot be imported here
     * (that package depends on this one).
     */
    LLM_PROXY_FIRST_RESPONSE_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
    LLM_PROXY_STREAM_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
    // Global request body size cap enforced by the Hono `bodyLimit` middleware.
    // Per-route caps (LLM proxy, signed-token upload sink) still apply on top.
    API_BODY_LIMIT_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .default(10 * 1024 * 1024),
    COOKIE_DOMAIN: z.string().optional(),
    DOCKER_SOCKET: z.string().default("/var/run/docker.sock"),
    // Empty string → undefined so downstream `??` fallbacks (and the sidecar
    // platform-network auto-detection) kick in when the var is forwarded empty
    // by Docker Compose / Coolify.
    PLATFORM_API_URL: z
      .string()
      .optional()
      .transform((v) => (v === "" ? undefined : v)),
    LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),

    // Sandbox backend: the id of the registered backend that starts a run's
    // sandbox (its sidecar, runners and workspace). Core registers "docker";
    // a module can register more (the built-in `firecracker` module, see
    // docs/architecture/FIRECRACKER.md). Absent or empty: the instance has no
    // sandbox backend, runs agents that need none, and refuses the others with
    // `sandbox_backend_missing` (an empty value is unset, like every key
    // here). No default. Kept as an open string: the value is checked once
    // modules have loaded, where an id that names no registered backend is a
    // fatal boot error listing the registered ids.
    SANDBOX_ADAPTER: z.string().optional(),
    // Ceiling on the sandbox's own network; `PROXY_URL` is only the route.
    SANDBOX_EGRESS: z.enum(SANDBOX_EGRESS_MODES).default("open"),

    // Runtime images (override for GHCR / custom registries). The sidecar,
    // the gateway of every sandbox, and the runner image of the `pi` runtime
    // (the sandbox's terminal and file tools), which the sidecar starts. The
    // platform pre-pulls both and keeps them warm on the Docker host. They are
    // a version contract with the platform: see the rule at the end of the
    // schema.
    SIDECAR_IMAGE: z.string().default("appstrate-sidecar:latest"),
    RUNNER_IMAGE_PI: z.string().default("appstrate-mcp-runner-pi:latest"),

    // The run loops this process hosts (unset byte limit = the runner's 2048 default).
    MODEL_RETRY_ENABLED: boolEnv("true"),
    MODEL_COMPACTION_ENABLED: boolEnv("true"),
    TOOL_RESULT_BYTE_LIMIT: z.coerce.number().int().positive().optional(),

    // Runtime-image warm-keeping sweep (Docker sandbox backend only). Every
    // tick: re-pull SIDECAR_IMAGE/RUNNER_IMAGE_PI if they went missing, and
    // reconcile one holder ("pin") container per image so a host-level
    // `docker image prune -a` cannot delete them between runs.
    //
    // Why both halves: pulling once at boot is not durable — any external
    // janitor (Coolify's nightly cleanup, a cron `docker system prune`, a
    // disk-pressure sweep) deletes images no container references, and the
    // next run then pays a multi-hundred-MB pull ON the run-boot critical
    // path. The pin container is the Docker-engine equivalent of
    // containerd's `io.cri-containerd.pinned` label (moby has no such
    // label, but prune never touches an image a container references); the
    // re-pull sweep is the equivalent of a Kubernetes image pre-puller
    // DaemonSet, and heals hosts where the pin was removed anyway.
    //
    // 0 disables the sweep entirely (no re-pull, no pin containers) for
    // operators who manage image lifetime themselves.
    RUNTIME_IMAGE_WARM_INTERVAL_SECONDS: z.coerce.number().int().min(0).default(300),

    // Per-run workspace volume init image. A minimal image (~5 MB) used
    // once per run to chown the freshly created Docker volume to UID
    // 1001 (the agent's `pi` user). Override only if your environment
    // can't pull from Docker Hub or you want a pre-baked busybox.
    WORKSPACE_INIT_IMAGE: z.string().default("busybox:1.37"),

    // Tmpfs size cap (megabytes) for the per-run workspace volume.
    // Tmpfs is RAM-backed, fast to allocate/destroy, and self-quoted —
    // ideal for ephemeral per-run scratch space. Set to 0 to fall back
    // to the local volume driver (host disk, no built-in quota).
    WORKSPACE_TMPFS_SIZE_MB: z.coerce.number().int().min(0).max(8192).default(512),

    // Ceiling on the total bytes of input files a single run may carry
    // into its workspace. Each file is delivered out-of-band (fetched
    // and streamed to disk by the agent), so this is a policy limit, not a
    // memory-safety floor — but it also bounds what the platform buffers
    // while consuming uploads. Default 256 MiB.
    WORKSPACE_MAX_FILES_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .default(256 * 1024 * 1024),

    // How long a consumed upload's bytes stay retained — and its upload://
    // URI stays re-consumable — after its FIRST consume. Within this window
    // the same staged upload can feed another run (re-trigger after cancel,
    // `rerun_from`) without a byte-identical re-upload; once the window
    // elapses the GC sweep drops the row and its storage object. Set to 0
    // to restore single-use semantics (consumed uploads become GC-eligible
    // immediately). Storage cost is bounded by the volume of uploads staged
    // within the window.
    UPLOAD_RETENTION_HOURS: z.coerce.number().min(0).max(720).default(24),

    // Max number of ACTIVE (unconsumed, unexpired) staged uploads a single
    // actor may hold at once. Bounds the row + reserved-slot footprint one
    // principal can book before consuming/expiring — a 429 on the (N+1)th
    // create. Computed from the live upload rows (no separate counter), so a
    // consumed or expired upload frees the budget immediately.
    UPLOAD_MAX_ACTIVE_PER_ACTOR: z.coerce.number().int().positive().default(50),

    // Ceiling on the summed DECLARED sizes of an org's RETAINED staged uploads
    // — the ones whose storage object is still on disk: unconsumed and
    // unexpired, PLUS consumed ones still inside the UPLOAD_RETENTION_HOURS
    // reuse window. A create whose declared size would push that total over
    // this is rejected (403 `storage_limit_exceeded`). Consuming an upload
    // therefore does NOT free its bytes until the GC sweep may drop the object
    // — that is the point: the ceiling tracks the bucket, not the row's status.
    // Bounds the ephemeral `uploads` bucket footprint per org before GC;
    // distinct from the durable ORG_STORAGE_QUOTA_BYTES. Default 2 GiB.
    UPLOAD_STAGING_MAX_BYTES_PER_ORG: z.coerce
      .number()
      .int()
      .positive()
      .default(2 * 1024 * 1024 * 1024),

    // Max number of files a single run may reference as input (uploads +
    // inline + appfile:// refs) AND publish as output (agent_output rows).
    // Bounds the per-run file COUNT the byte caps do not (thousands of
    // tiny files). Enforced platform-side at input-parse (413) and at
    // agent-output commit under the org FOR UPDATE lock (413
    // `file_count_exceeded`). Default 200.
    RUN_MAX_FILES: z.coerce.number().int().positive().default(200),

    // Per-file ceiling on a durable file (materialized upload or agent
    // output). Enforced synchronously at write time — over-cap writes 413.
    // Default 100 MiB, aligned with the staged-upload absolute ceiling.
    FILE_MAX_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .default(100 * 1024 * 1024),

    // Per-org durable-storage quota in bytes. Checked synchronously against
    // `organizations.files_bytes_used` before a file write (403
    // `storage_limit_exceeded` on over-cap). Absent ⇒ unlimited (OSS default);
    // the billing module (`@appstrate/module-billing`) sets a plan value in the same column.
    ORG_STORAGE_QUOTA_BYTES: z.coerce.number().int().positive().optional(),

    // Ceiling on the total bytes of files a single run may publish as
    // output. Default 256 MiB.
    RUN_MAX_OUTPUT_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .default(256 * 1024 * 1024),

    // Default retention for durable files, in days. Applied as `expires_at`
    // at creation time so the operator sets an instance-wide policy (GitLab
    // pattern). Absent ⇒ permanent (files never auto-expire) — the OSS
    // default; livrable expiry is the #1 complaint, so this stays opt-in.
    FILE_RETENTION_DAYS: z.coerce.number().int().positive().optional(),

    // Poll cadence for the transactional storage-deletion worker (the outbox
    // that physically purges S3/FS objects after their DB row is gone). Each
    // pass claims a bounded batch of due `storage_deletion_jobs` and attempts
    // the delete; failures back off exponentially and retry forever (deletion
    // must never be abandoned). 60s balances purge latency against DB churn.
    STORAGE_DELETION_WORKER_INTERVAL_MS: z.coerce.number().int().positive().default(60_000),

    // Separate origin for serving untrusted agent-generated HTML previews.
    // When set, `GET /api/files/:id` mints its
    // `preview_url` on THIS origin instead of `APP_URL` — the operator points a
    // second registrable domain (eTLD+1) at the same server. A distinct
    // registrable domain is the strongest isolation: the browser gives the
    // preview its own cookie jar, storage partition, and process (site
    // isolation), so untrusted script can never reach the app's session even if
    // the sandbox is somehow defeated. Absent ⇒ previews are served same-origin
    // on `APP_URL` (still hardened: opaque-sandbox iframe + strict CSP + injected
    // meta CSP), which is defensible for render-only content. Appstrate Cloud
    // always sets it. No trailing slash required — it is trimmed when the URL is built.
    //
    // ENFORCED (boot fails, loudly): an absolute URL whose HOST differs from
    // `APP_URL`'s — plus https:// in production, the same rule `APP_URL`
    // carries. This is not stylistic, even though the preview route
    // grants a configured value no behavioural exemption:
    // `mayServeActiveHtml()` reads the loading context and nothing else, so
    // agent HTML is ACTIVE only for a proven `Sec-Fetch-Dest: iframe` load in
    // every mode.
    //
    // What a same-host value costs is NOT what an earlier version of this note
    // claimed. A proxy stripping the response CSP does not put agent script on
    // the app's host with the SPA's localStorage and cookies: the only context
    // that renders active HTML is the SPA's `<iframe sandbox="allow-scripts">`,
    // and that ATTRIBUTE survives header stripping, so the file stays
    // opaque-origin either way. The residuals that are actually real, and that a
    // separate host is the only remaining layer against:
    //  - a user agent that ignores sandboxing altogether — it would ignore the
    //    iframe attribute exactly as it ignores the header, so neither copy of
    //    the sandbox is a backstop for the other;
    //  - a FUTURE same-origin embedder that frames the preview WITHOUT the
    //    attribute. `frame-ancestors <appOrigin>` deliberately permits any
    //    app-origin page to frame it, so for such an embedder the response
    //    header is the only control — and a stripped header then leaves
    //    agent-authored inline script (the CSP grants `script-src
    //    'unsafe-inline'`; the page has to render) executing with a real origin
    //    on the app's own host;
    //  - and, independently of any failure at all, the ordinary benefit: a
    //    distinct storage partition, cookie jar and process.
    // A separate host outlives all three, which is exactly why it is fail-boot
    // rather than a warning; presence must never be mistaken for separation.
    //
    // The bar is HOST inequality — deliberately ONE check, sitting between the
    // two obvious candidates:
    //  - Stricter than ORIGIN inequality, because cookies are host-scoped, not
    //    origin-scoped: `https://app.example.com` and
    //    `https://app.example.com:8443` are different origins that share one
    //    cookie jar, so a port- or scheme-only "separation" is not one.
    //  - Weaker than requiring a different REGISTRABLE domain (eTLD+1), which
    //    is genuinely the stronger boundary — a sibling subdomain still
    //    receives cookies scoped to the parent (`Domain=.example.com`) and
    //    shares the site for `SameSite` purposes. Not machine-enforced because
    //    deciding eTLD+1 correctly requires the Public Suffix List
    //    (`example.co.uk`, `*.github.io`), a data dependency this dependency-light
    //    package will not carry, and a hand-rolled "last two labels" heuristic
    //    would both reject legitimate deployments and hand out false assurance.
    //    A separate registrable domain stays the documented RECOMMENDATION
    //    (docs/ENV.md, examples/self-hosting/README.md); a separate host is the
    //    machine-checked FLOOR.
    USERCONTENT_URL: z.url().optional(),

    // Redis (optional — falls back to in-memory adapters when absent)
    REDIS_URL: z.string().optional(),

    // The instance's upstream egress proxy for runs: their `api_call`s, sent by
    // the platform, and the forward proxy of their `@appstrate/sandbox` runner,
    // in the sidecar. Same rule as the sidecar's own start
    // (`parseUpstreamProxyUrl`): blank is no proxy, an invalid value fails
    // boot with a reason that never quotes it (it can carry credentials). The
    // value is kept as given (trimmed): each reader parses it again.
    PROXY_URL: z
      .string()
      .optional()
      .transform((raw, ctx) => {
        const parsed = parseUpstreamProxyUrl(raw);
        if (!parsed.ok) {
          ctx.addIssue({ code: "custom", message: parsed.reason });
          return z.NEVER;
        }
        return parsed.proxy ? raw!.trim() : undefined;
      }),

    // Internal-host SSRF allowlist (opt-in). Comma-separated hostnames the
    // operator explicitly trusts on a private address — every platform egress
    // site that consults it (OAuth token exchange/refresh/discovery, LLM
    // upstreams, model tests, credential-proxy targets, remote MCP
    // servers, and the sidecar's own gates) skips ONLY the host blocklist for
    // these hosts so self-hosted deployments can reach internal upstreams.
    // Entries are bare hostnames or IPv4 addresses (grammar in
    // `parseEgressAllowInternalHosts`). A refused entry fails boot with one
    // issue per entry, so the parsed value is a Set of exact hostnames.
    EGRESS_ALLOW_INTERNAL_HOSTS: z
      .string()
      .optional()
      .transform((raw, ctx) => {
        const { hosts, invalid } = parseEgressAllowInternalHosts(raw);
        for (const message of invalid) ctx.addIssue({ code: "custom", message });
        return hosts;
      }),

    // Run token signing (required). Dedicated HMAC secret for run bearer
    // tokens — without a key, `Bun.CryptoHasher("sha256", undefined)`
    // degrades to an UNKEYED hash of the runId and anyone who knows a runId
    // (logs, monitoring) can forge its token, so the keyring must never be
    // empty. Same tier as UPLOAD_SIGNING_SECRET.
    //
    // Comma-separated keyring for online rotation (single value = keyring of
    // one): the FIRST key signs new run tokens, ALL keys verify, so rotation
    // does not kill event ingestion for in-flight runs. Rotation pattern:
    // prepend the new key + restart, wait out the longest in-flight run, drop
    // the old key + restart. Each key must be ≥16 chars (and thus comma-free).
    RUN_TOKEN_SECRET: z
      .string()
      .min(1, "RUN_TOKEN_SECRET is required")
      .refine((v) => v.split(",").every((k) => k.length >= 16), {
        message: "RUN_TOKEN_SECRET: each comma-separated key must be at least 16 chars",
      }),

    // Social auth (optional — enables Google/GitHub/Microsoft sign-in when both are set)
    GOOGLE_CLIENT_ID: z.string().optional(),
    GOOGLE_CLIENT_SECRET: z.string().optional(),
    GITHUB_CLIENT_ID: z.string().optional(),
    GITHUB_CLIENT_SECRET: z.string().optional(),
    MICROSOFT_CLIENT_ID: z.string().optional(),
    MICROSOFT_CLIENT_SECRET: z.string().optional(),
    // Audience of the Microsoft sign-in, chosen by the operator: `organizations`
    // (any work or school account), `common` (those plus personal Microsoft
    // accounts), `consumers` (personal accounts only) or one tenant's GUID.
    MICROSOFT_TENANT_ID: z
      .union([z.enum(["organizations", "common", "consumers"]), z.guid()])
      .default("organizations"),

    // Legal URLs (optional — displayed in footer when set)
    LEGAL_TERMS_URL: z.string().optional(),
    LEGAL_PRIVACY_URL: z.string().optional(),

    // AFPS bundle signing
    //
    // AFPS_TRUST_ROOT: JSON array of trusted publishers:
    //   [{ "keyId": "...", "publicKey": "<base64>", "comment": "..." }]
    // Bundles signed by a key not in this list (directly or via chain) are
    // rejected when AFPS_SIGNATURE_POLICY=required.
    AFPS_TRUST_ROOT: jsonEnv<unknown[]>("[]"),
    // AFPS_SIGNATURE_POLICY — how to treat bundle signatures at load:
    //   - "off"      — no verification, unsigned bundles accepted
    //   - "warn"     (default) — verify if signed; log warnings on unsigned/invalid
    //   - "required" — reject unsigned and invalid bundles (load fails)
    // System packages ship inside the image and are exempt from all three.
    AFPS_SIGNATURE_POLICY: z.enum(["off", "warn", "required"]).default("warn"),

    // SMTP (optional — enables email verification when all are set)
    SMTP_HOST: z.string().optional(),
    SMTP_PORT: z.coerce.number().int().positive().default(587),
    SMTP_USER: z.string().optional(),
    SMTP_PASS: z.string().optional(),
    SMTP_FROM: z.string().optional(),

    // Auth lockdown (self-hosting) — see examples/self-hosting/AUTH_MODES.md.
    //
    // Default behavior is "open mode": anyone who can reach the instance
    // may sign up and create their own organization (good for SaaS / demo).
    // Self-hosters who want "closed mode" (invitation-only) flip these on.
    //
    // AUTH_DISABLE_SIGNUP — when true, blocks brand-new account creation
    // (email/password, magic-link, social OIDC). Three exceptions always pass:
    //   1. Email matches a pending+non-expired invitation in `org_invitations`.
    //   2. Email is in AUTH_PLATFORM_ADMIN_EMAILS, on proof of ownership.
    //   3. Email matches AUTH_BOOTSTRAP_OWNER_EMAIL, on proof of ownership.
    AUTH_DISABLE_SIGNUP: z
      .string()
      .default("false")
      .refine((v) => v === "true" || v === "false", {
        message: "AUTH_DISABLE_SIGNUP must be 'true' or 'false'",
      })
      .transform((v) => v === "true"),
    // AUTH_DISABLE_ORG_CREATION — when true, only platform admins (see
    // AUTH_PLATFORM_ADMIN_EMAILS) may call POST /api/orgs. Org-less users
    // see a "waiting for invitation" page instead of /onboarding/create.
    AUTH_DISABLE_ORG_CREATION: z
      .string()
      .default("false")
      .refine((v) => v === "true" || v === "false", {
        message: "AUTH_DISABLE_ORG_CREATION must be 'true' or 'false'",
      })
      .transform((v) => v === "true"),
    // AUTH_ALLOWED_SIGNUP_DOMAINS — comma-separated email domain allowlist.
    // When set, signups (outside the 3 exceptions above) are limited to
    // emails whose domain matches one entry. Empty / unset = no domain
    // restriction. Case-insensitive, no leading "@". Example:
    //   AUTH_ALLOWED_SIGNUP_DOMAINS=acme.com,foo.io
    //
    // Validation rejects clearly malformed entries (whitespace inside,
    // missing TLD, invalid chars) at boot — silently treating "acme . com"
    // as "no match" would only surface as "why doesn't signup work" later.
    AUTH_ALLOWED_SIGNUP_DOMAINS: z
      .string()
      .default("")
      .transform((s) =>
        s
          .split(",")
          .map((d) => d.trim().toLowerCase().replace(/^@/, ""))
          .filter(Boolean),
      )
      .refine(
        (arr) =>
          arr.every((d) =>
            /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(d),
          ),
        {
          message:
            "AUTH_ALLOWED_SIGNUP_DOMAINS must be a comma-separated list of valid domains (e.g. 'acme.com,foo.io')",
        },
      ),
    // AUTH_PLATFORM_ADMIN_EMAILS — comma-separated email allowlist of
    // platform-level admins. Bypass AUTH_DISABLE_SIGNUP and may call
    // POST /api/orgs even when AUTH_DISABLE_ORG_CREATION=true.
    // Declarative on purpose: no UI, no migration, IaC-friendly. Comparison
    // is case-insensitive against the user's normalized email.
    AUTH_PLATFORM_ADMIN_EMAILS: z
      .string()
      .default("")
      .transform((s) =>
        s
          .split(",")
          .map((e) => e.trim().toLowerCase())
          .filter(Boolean),
      )
      .refine((arr) => arr.every((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)), {
        message: "AUTH_PLATFORM_ADMIN_EMAILS must be a comma-separated list of valid emails",
      }),
    // AUTH_BOOTSTRAP_OWNER_EMAIL — declarative bootstrap path for fresh
    // self-hosted instances in closed mode. An organization is auto-created
    // with this account as owner when the account is, on proof of ownership.
    //
    // Empty is allowed (open mode); anything else must look like an email
    // so a typo (`AUTH_BOOTSTRAP_OWNER_EMAIL=admin`) is caught at boot
    // rather than silently disabling the bootstrap path.
    AUTH_BOOTSTRAP_OWNER_EMAIL: z
      .string()
      .default("")
      .transform((s) => s.trim().toLowerCase())
      .refine((v) => v === "" || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), {
        message: "AUTH_BOOTSTRAP_OWNER_EMAIL must be a valid email or empty",
      }),
    // AUTH_BOOTSTRAP_ORG_NAME — display name of the bootstrap org. Defaults
    // to "Default" when unset. Slug is derived from the name.
    AUTH_BOOTSTRAP_ORG_NAME: z.string().default("Default"),
    // AUTH_SESSION_COOKIE_CACHE_SECONDS — TTL of Better Auth's signed
    // `session_data` cookie. `0` (the default) DISABLES the cookie cache, so
    // every authenticated request reads the session from Postgres.
    //
    // Enabling it trades a DB read per request for a revocation DELAY: a
    // session revoked (logout elsewhere, member removed, admin action) stays
    // accepted until the cached copy expires, because the check that would
    // notice is the DB read being skipped. That window is exactly this value,
    // which is why it is expressed in seconds and why the default is off —
    // the number IS the security exposure, and it must be chosen deliberately
    // per deployment rather than inherited.
    //
    // Measured behavior of the whole matrix (login, expiry + regeneration,
    // logout, cross-device revocation, freshness gate, realm guard):
    // `apps/api/test/integration/auth/session-cookie-cache.test.ts`.
    AUTH_SESSION_COOKIE_CACHE_SECONDS: z.coerce.number().int().min(0).default(0),
    // AUTH_BOOTSTRAP_TOKEN — one-shot token that creates the owner account.
    // The CLI generates a 256-bit token at install time, writes it into
    // .env, and prints a banner with the redemption URL. The platform
    // reads it at boot, holds it in memory, and lets the first POST to
    // /api/auth/bootstrap/redeem with a matching token claim ownership
    // of the instance — clearing the token in-memory after a single use.
    //
    // Empty (default) = no pending token = normal signup flow. Format
    // matches the CLI's `generateBootstrapToken()` output: base64url,
    // 22-128 chars, alphanumerics + `_-`. The 22-char floor enforces
    // ~128 bits of entropy so a hand-edited `.env` (e.g. `=foo`) cannot
    // bring the brute-force window into reach of the per-IP rate limit;
    // the auth path then validates the exact bytes via timing-safe
    // compare. The CLI's `generateBootstrapToken()` emits 43 chars / 256
    // bits, well above the floor.
    AUTH_BOOTSTRAP_TOKEN: z
      .string()
      .default("")
      .refine((v) => v === "" || /^[A-Za-z0-9_-]{22,128}$/.test(v), {
        message:
          "AUTH_BOOTSTRAP_TOKEN must be empty or a base64url string (22-128 chars, [A-Za-z0-9_-]) — the 22-char floor enforces ~128 bits of entropy",
      }),
  })
  .refine((env) => !env.S3_BUCKET || env.S3_REGION, {
    message: "S3_REGION is required when S3_BUCKET is set",
    path: ["S3_REGION"],
  })
  .refine((env) => env.WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS < env.REMOTE_RUN_REPLAY_WINDOW_SECONDS, {
    message:
      "WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS must be strictly less than REMOTE_RUN_REPLAY_WINDOW_SECONDS so a replayed event cannot slip past the dedup cache between expiries",
    path: ["WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS"],
  })
  .refine((env) => env.NODE_ENV !== "production" || isProductionSafeUrl(env.APP_URL), {
    message: "APP_URL must use https:// when NODE_ENV=production (http://localhost is allowed)",
    path: ["APP_URL"],
  })
  // A production `APP_URL` that is not plain-http loopback is reached through a
  // reverse proxy, and there `TRUST_PROXY=false` makes `lib/client-ip.ts`
  // ignore `X-Forwarded-For` and hand every caller the proxy's own address:
  // per-IP limiters and audit records collapse into one bucket per instance.
  // The loopback carve-out is a topology the repo ships — the CLI's local tiers
  // and `scripts/health-container-e2e.sh` both run this image, whose Dockerfile
  // bakes in `NODE_ENV=production`, on `http://127.0.0.1` with nothing in front.
  .refine(
    (env) =>
      env.NODE_ENV !== "production" ||
      !servedThroughReverseProxy(env.APP_URL) ||
      trustsForwardedChain(env.TRUST_PROXY),
    {
      message:
        "TRUST_PROXY must name the reverse-proxy hop count in production (TRUST_PROXY=1 behind a single proxy): with TRUST_PROXY=false every client resolves to the proxy's own address and per-IP rate limits and audit records collapse to one bucket",
      path: ["TRUST_PROXY"],
    },
  )
  .refine((env) => env.MIGRATIONS_ON_BOOT !== "verify" || !!env.DATABASE_URL, {
    message:
      "MIGRATIONS_ON_BOOT=verify requires DATABASE_URL: an embedded PGlite database opens in one process, so nothing else can have migrated it. Use MIGRATIONS_ON_BOOT=apply (the default) without DATABASE_URL.",
    path: ["MIGRATIONS_ON_BOOT"],
  })
  // The platform, `SIDECAR_IMAGE` and `RUNNER_IMAGE_PI` are a version
  // contract, not three independent knobs: the platform drives the sidecar's
  // control port, the sidecar starts the pi runner and speaks MCP to it, and
  // the sandbox server the runner executes ships with the platform and imports
  // the SDK the runner image carries. A trio that disagrees boots fine and then
  // fails runs with an error naming none of the three. Detectable here, before
  // anything starts. The rule itself, both carve-outs and the worked examples
  // live with the comparison in `@appstrate/core/image-ref`.
  //
  // The platform's own version is `APP_VERSION` — already declared above,
  // already baked into the image by the Dockerfile (`ARG` → `ENV`, fed by the
  // release workflow's `github.ref_name`), already surfaced on /health. The
  // platform only joins the comparison when all three values are release
  // versions — `APP_VERSION` is a git ref name, so it can equal an image tag
  // only in the one family the two namespaces share. Any other build stamp
  // (`dev`, the Dockerfile ARG default and the source-run fallback;
  // `health-container-e2e`, what the health e2e job builds with) or any alias
  // tag family the release also publishes (`latest`, `1.0`, `sha-<sha>`) takes
  // it out, which is what keeps dev boxes, preview deployments, that CI job and
  // `:latest` consumers booting.
  //
  // Deliberately NOT conditioned on `SANDBOX_ADAPTER`. The rule is a property
  // of the values, and every backend that consumes them wants it: the Docker
  // backend starts both images, and the firecracker rootfs build
  // (`modules/firecracker/scripts/build-rootfs.sh`) reads both from this same
  // environment to bake a guest image. An instance with no backend inherits the
  // matching defaults, so the rule is a no-op for it rather than a hazard, and
  // branching on a backend id would put a closed list of backends back in the
  // codebase that the backend registry exists to keep open.
  //
  // `superRefine`, not `refine`, because the message has to name which of the
  // three is out of step and what each one currently claims.
  .superRefine((env, ctx) => {
    const mismatch = findRuntimeImageTagMismatch({
      platformVersion: env.APP_VERSION,
      sidecarImage: env.SIDECAR_IMAGE,
      runnerImage: env.RUNNER_IMAGE_PI,
    });
    if (!mismatch) return;
    ctx.addIssue({
      code: "custom",
      message: describeRuntimeImageMismatch(mismatch),
      // Anchor on a ref the operator can change. When the platform is the odd
      // one out both images have to move and neither is the outlier;
      // `APP_VERSION` is baked into the image, so an operator cannot set it.
      // SIDECAR_IMAGE is where they start, and the message says "BOTH images
      // have to move".
      path: [mismatch.oddOneOut === "runner" ? "RUNNER_IMAGE_PI" : "SIDECAR_IMAGE"],
    });
  })
  // The untrusted-preview origin must actually BE a different origin. See the
  // long note on USERCONTENT_URL above for what a same-host value costs: it is
  // not "a stripped header puts script on the app's host" (the SPA iframe's
  // own `sandbox` attribute survives that), it is a UA that ignores sandboxing
  // at all, a future app-origin embedder that frames the preview without the
  // attribute, and the storage/cookie/process partition itself.
  .refine(
    (env) => {
      if (!env.USERCONTENT_URL) return true;
      const appHost = urlHost(env.APP_URL);
      const previewHost = urlHost(env.USERCONTENT_URL);
      // APP_URL was normalized to an origin above. Keep the null fallback for
      // the optional preview URL so this cross-field refinement never throws.
      return appHost === null || previewHost === null || appHost !== previewHost;
    },
    {
      message:
        "USERCONTENT_URL must be a DIFFERENT host than APP_URL — a copy of APP_URL (or the same host on another port/scheme) is not isolation. The file-preview route serves agent-authored HTML as ACTIVE content only for a proven iframe load, in every mode, so a configured value buys no extra execution context; what it buys is the isolation of the execution that does happen. Today that execution happens in the SPA's `<iframe sandbox=\"allow-scripts\">`, whose sandbox attribute holds even if the response CSP is stripped in transit — so the host separation is not about a stripped header. It is about the cases where nothing else is left: a user agent that ignores sandboxing altogether (it ignores the attribute too), and a future app-origin page that frames the preview WITHOUT the attribute — `frame-ancestors` permits any app-origin embedder, so there the response header is the only control, and untrusted inline script that escapes it is then executing with a real origin on the app's own host. A separate host also buys the ordinary partition: its own cookie jar, storage and process. Enforced at boot rather than merely recommended because none of it is verifiable at runtime. Point it at a separate domain resolving to the same server (ideally a separate registrable domain / eTLD+1, e.g. appstrate-usercontent.example vs app.example.com), or leave it unset to serve previews same-origin.",
      path: ["USERCONTENT_URL"],
    },
  )
  .refine(
    (env) =>
      env.NODE_ENV !== "production" ||
      !env.USERCONTENT_URL ||
      isProductionSafeUrl(env.USERCONTENT_URL),
    {
      message:
        "USERCONTENT_URL must use https:// when NODE_ENV=production (http://localhost is allowed)",
      path: ["USERCONTENT_URL"],
    },
  );

// ─── Getter ──────────────────────────────────────────────────

export type Env = z.infer<typeof envSchema>;

/** Which social sign-in providers are on, keyed by Better Auth provider id. */
export type SocialProviderFlags = Record<"google" | "github" | "microsoft", boolean>;

/** The instance-level social sign-in providers: each is on when both halves of its env pair are set. */
export function envSocialProviders(env: Env): SocialProviderFlags {
  return {
    google: !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
    github: !!(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
    microsoft: !!(env.MICROSOFT_CLIENT_ID && env.MICROSOFT_CLIENT_SECRET),
  };
}

// `createEnvGetter` coalesces `""` → `undefined` across the entire
// process.env snapshot before validating, so `.default(...)` fires
// uniformly for compose's `${VAR:-}` pattern. No per-field opt-in
// needed; see `@appstrate/core/env::sanitizeEnv` for the rationale.
const { getEnv, resetCache } = createEnvGetter(envSchema);

export { getEnv };
export const _resetCacheForTesting = resetCache;
export {
  INFRA_ENV_KEYS,
  PLATFORM_ENV_NAMESPACES,
  envNamespace,
  findUnreadEnvKeys,
} from "./env-key-inventory.ts";
