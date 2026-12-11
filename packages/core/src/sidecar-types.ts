// SPDX-License-Identifier: Apache-2.0

/**
 * Shared sidecar configuration types.
 *
 * Defined in @appstrate/core so that both the backend orchestrator
 * (apps/api) and the sidecar runtime (runtime-pi/sidecar) reference
 * a single source of truth for the wire-level shape they exchange
 * via environment variables at container start.
 */

import { deliverySchema } from "@afps-spec/schema";
import { z } from "zod";
import { scopeTokenSchema, type IntegrationManifest } from "./integration.ts";
import { MAX_REQUIRED_SCOPES } from "./www-authenticate.ts";

/**
 * Manifest `auths.{key}.delivery.http` block — the header-render config the
 * sidecar's connect-login primitive feeds to `resolveHttpDelivery`. Reused
 * verbatim from the integration manifest type so the spawn-side and
 * sidecar-side shapes can never drift.
 */
export type ManifestDeliveryHttp = NonNullable<
  NonNullable<IntegrationManifest["auths"]>[string]["delivery"]["http"]
>;

/**
 * Header the AGENT container stamps on every request to its sidecar's control
 * surface (`/llm/*`, `/mcp`, `/integrations/boot-report`),
 * carrying {@link SidecarConfig.sidecarAuthToken}.
 *
 * A dedicated header rather than `Authorization`: on `/llm/*` that slot already
 * carries the placeholder credential the sidecar replaces with its own upstream
 * auth, so reusing it would collide with the one thing that surface exists to do.
 *
 * Container → sidecar only: the `/llm/*` passthrough strips it (and the
 * `x-appstrate-pi-sdk` sibling) from the forwarded header set, so the sidecar's
 * own credential never travels next to it.
 */
export const SIDECAR_AUTH_HEADER = "x-appstrate-sidecar-auth";

/**
 * The call-journal shutdown budget, one margin at each step so every wait outlasts the one inside
 * it: the sidecar's drain gives up first, the agent's `POST /calls/flush` wait ends after it, and
 * the orchestrators' SIGTERM grace ends after both.
 */
export const CALL_JOURNAL_DRAIN_DEADLINE_MS = 4_000;
export const CALL_JOURNAL_FLUSH_TIMEOUT_MS = CALL_JOURNAL_DRAIN_DEADLINE_MS + 500;
export const SIDECAR_SIGTERM_GRACE_SECONDS = Math.ceil(
  (CALL_JOURNAL_FLUSH_TIMEOUT_MS + 500) / 1000,
);

/**
 * Sidecar runtime configuration. The sidecar process reads this from its
 * own environment at boot and uses it for the lifetime of the run. The
 * platform sends every field as an env var when spawning the container.
 */
export interface SidecarConfig {
  runToken: string;
  /**
   * Per-run secret the AGENT container must present on
   * {@link SIDECAR_AUTH_HEADER} to reach the sidecar's control surface.
   *
   * NOT {@link runToken} and carries none of its authority: it authenticates
   * "I am the agent container talking to my own sidecar" and nothing else. The
   * zero-knowledge boundary is unchanged — the agent still holds no token that
   * can call the platform back, and this one cannot be used to derive one.
   *
   * It exists because the per-run Docker network is NOT a boundary between the
   * agent and its siblings: `integration-runtime-adapter-docker.ts` attaches
   * every third-party integration runner to the same bridge and hands it
   * `http://sidecar:<port>`. Without this token a `source.kind: "local"`
   * integration reaches the LLM proxy with one `curl` and spends the org's
   * provider credential unattributed.
   *
   * Absent ⇒ the sidecar cannot authenticate anyone and answers 401 on the
   * whole control surface (`/health` excepted). There is no unauthenticated
   * fallback.
   */
  sidecarAuthToken?: string;
  platformApiUrl: string;
  proxyUrl?: string;
  llm?: LlmProxyConfig;
  /**
   * Upstream model's total context window (tokens). When set, the sidecar's
   * {@link TokenBudget} adds a pre-flight guard: an `api_call` whose
   * inline emission would push cumulative tool-output tokens past
   * `modelContextWindow - modelMaxTokens` (reserve for the response) spills
   * to the blob store instead — preventing a parallel batch of large
   * tool_results from blowing past the upstream model's hard limit before
   * Pi SDK's turn-boundary compaction has a chance to fire.
   */
  modelContextWindow?: number;
  /**
   * Reserve (tokens) the upstream model keeps for its response. Defaults
   * to a conservative fraction of {@link modelContextWindow} when unset.
   * Sourced from the resolved model's `maxTokens` — same value the runner
   * passes to Pi SDK's compaction settings.
   */
  modelMaxTokens?: number;
}

/**
 * Platform → orchestrator spawn-boundary spec. Strict subset of
 * {@link SidecarConfig}: `platformApiUrl` is intentionally absent because
 * each orchestrator resolves it from its own context (Docker network
 * detection for the docker adapter, loopback for the process adapter)
 * right before spawning the container — see
 * `RunOrchestrator.resolvePlatformApiUrl`. Letting callers supply
 * a URL here would duplicate that resolution and let the two answers
 * drift apart.
 */
export interface SidecarLaunchSpec {
  runToken: string;
  /**
   * See {@link SidecarConfig.sidecarAuthToken}. Minted per run by the launcher
   * and handed to BOTH sides of the pair: here (→ the sidecar's
   * `SIDECAR_AUTH_TOKEN` env var) and to `buildRuntimePiEnv` (→ the agent
   * container's `SIDECAR_AUTH_TOKEN`). Omitted only for a connect-run, whose
   * sidecar exits before it ever serves the agent surface.
   */
  sidecarAuthToken?: string;
  proxyUrl?: string;
  llm?: LlmProxyConfig;
  /** See {@link SidecarConfig.modelContextWindow}. */
  modelContextWindow?: number;
  /** See {@link SidecarConfig.modelMaxTokens}. */
  modelMaxTokens?: number;
  /**
   * Integrations to bootstrap inside the sidecar. Each entry
   * declares an `type: integration` AFPS package the agent depends on —
   * the sidecar extracts the bundle, spawns the integration's MCP
   * server, and multiplexes its tools onto the agent-facing `/mcp`
   * surface. Empty / omitted = no integrations.
   *
   * Serialised by the orchestrator as the
   * `INTEGRATIONS_TO_SPAWN_JSON` env var read by
   * `runtime-pi/sidecar/server.ts`.
   */
  integrations?: ReadonlyArray<IntegrationSpawnSpec>;
  /**
   * P4 — connect-run mode (`runAt: "link"`). When set, the sidecar runs in
   * "connect mode": it boots the SINGLE integration carried in `integrations`,
   * runs its `login` MCP tool exactly once (`runConnectOnce`), emits the
   * captured credential bundle on a sentinel stdout line, and exits — the
   * agent-facing `/mcp` server is never started.
   *
   * Serialised by the orchestrator as the `CONNECT_LOGIN_JSON` env var read by
   * `runtime-pi/sidecar/server.ts`. The value is the same single
   * {@link IntegrationSpawnSpec} (with its `connectLogin` block) that
   * `integrations` carries; it is sensitive (the `connectLogin.inputs` plane
   * is the decrypted login secret) and never logged.
   */
  connectLoginSpec?: IntegrationSpawnSpec;
  /**
   * P4 — connect-run result-channel key. Set only alongside
   * {@link connectLoginSpec}. A base64-encoded 32-byte AES-256 key the
   * launcher generates per connect-run and hands the sidecar (as the
   * `CONNECT_RESULT_KEY` env var) so the sidecar can encrypt the captured
   * credential bundle before writing it to its `APPSTRATE_CONNECT_RESULT:`
   * sentinel line. The sidecar's stdout is captured by the orchestrator (Docker
   * logging driver → log collection in prod); encrypting the bundle keeps the
   * plaintext credential off that surface. The launcher retains the key
   * in-memory and decrypts the sentinel — the key itself is never serialized to
   * the bundle, logged, or persisted. Same trust channel as `connectLoginSpec`
   * (both ride sidecar-spawn env). Omitted for non-connect runs.
   */
  connectResultKey?: string;
}

/**
 * Per-connection spec consumed by the sidecar. The platform launcher
 * resolves the chain `agent.dependencies.integrations[id] →
 * spacePackages → integration_connections` and emits one entry per
 * connection bound to each installed integration.
 *
 * Bundle bytes are NOT inlined — they would blow past the Linux env
 * size limit (~1 MB) on real-world servers (the Gmail MCP server
 * + its npm deps is ~5 MB). For local-source integrations the sidecar
 * fetches the integration's own archive (it carries the server payload) at boot from
 * `GET /internal/integration-bundle/:scope/:name` using the same
 * Bearer run-token as the credentials surface.
 */
/**
 * Per-auth HTTP injection plan embedded in {@link IntegrationSpawnSpec}.
 * Extends the connect-side `HttpDeliveryPlan` shape with the two fields
 * the sidecar needs but the proxy planner doesn't: which manifest URIs
 * the auth is authorised for, and when the credential expires (for
 * proactive refresh scheduling).
 */
export interface HttpDeliveryAuthSpec {
  /** Auth type from the manifest (`oauth2` | `api_key` | `basic` | `custom`). */
  authType: string;
  /** Header name to inject (e.g. `Authorization`). */
  headerName: string;
  /** Prefix prepended to the value (e.g. `"Bearer "`). May be empty. */
  headerPrefix: string;
  /** Rendered header value (already base64-encoded if the manifest declared it). */
  value: string;
  /** When `false` (default), the MITM proxy strips any caller-supplied header of the same name. */
  allowServerOverride: boolean;
  /**
   * URI patterns this auth is authorised for — glob-style strings rendered per
   * connection from `manifest.auths.{key}.authorized_uris`. The sidecar's planner uses these
   * to decide which auth (if any) applies to each upstream request.
   */
  authorizedUris: readonly string[];
  /**
   * Epoch milliseconds the credential expires at. `null` when expiry is unknown
   * (api_key, basic, custom) — sidecar refresh logic is skipped in that case.
   */
  expiresAtEpochMs: number | null;
}

/**
 * One credential-injecting `api_call` tool — a single auth opted into the
 * `_meta["dev.appstrate/api"]` vendor extension. See
 * {@link IntegrationSpawnSpec.apiCalls}.
 */
export interface ApiCallSpec {
  /** Which declared auth supplies credentials + authorized_uris. */
  authKey: string;
  /**
   * Agent-facing tool name (before the `{namespace}__` prefix). `api_call` for
   * a single opted-in auth; `api_call__{authToken}` when several are opted in.
   * Short auth keys are the token verbatim; long keys use a stable bounded
   * alias while {@link authKey} retains the complete credential lookup key.
   */
  toolName: string;
  /**
   * `auths.{authKey}.authorized_uris` as DECLARED (unrendered). Matching uses the connection's
   * rendered list from the credentials source; this one decides which hosts are named literally
   * (cookie siblings, eligible for the SSRF exemption), which a `{$credential.<field>}` entry never is.
   */
  authorizedUris: readonly string[];
  /**
   * Skip the `authorized_uris` allowlist (SSRF blocklist still applies).
   * From `auths.{authKey}.allow_all_uris` — for user-supplied base URLs.
   */
  allowAllUris?: boolean;
  /** Resumable-upload protocols the tool advertises (may be empty). */
  uploadProtocols?: readonly string[];
}

/** The published interface accepts readonly lists and supports downstream declaration merging.
 * The sidecar contract test checks its complete wire shape against the decoder below. */
export interface IntegrationSpawnSpec {
  /** Integration package id (e.g. `@appstrate/gmail-mcp`). */
  integrationId: string;
  /** McpHost namespace — tool names are prefixed with `{namespace}__`. */
  namespace: string;
  /**
   * The bound connection this spec serves (N specs of one integration share the
   * namespace); `label` is the `connection` selector value. Absent on a connect run and for an
   * unauthenticated integration (AFPS §7.2), which injects nothing.
   */
  connection?: { id: string; label: string; accountId: string | null };
  /**
   * AFPS source kind — peer discriminant for the sidecar's spawn-mode
   * dispatch. Mirrors `manifest.source.kind` from the integration manifest
   * and is the authoritative selector for the local/remote/api branches in
   * `integrations-boot.ts`.
   *
   * Lives at the spawn-spec top level (not on `manifest.server.type`) to
   * keep `manifest.server.type` aligned with the AFPS `source.server.type`
   * enum (`node|python|binary|uv`) — an `"http"` sentinel there would collide
   * with that enum and be an Appstrate-internal protocol field that never
   * appears in a real manifest.
   *
   *   - `"local"`  → spawn a runner container/subprocess from the
   *                  integration's own archive (server payload).
   *   - `"remote"` → open a Streamable HTTP MCP client against
   *                  `manifest.server.url`; no bundle, no MITM.
   *   - `"none"`   → no MCP backing; the sidecar skips spawn. The only tools
   *                  it can expose are the `api_call` tool(s) declared via the
   *                  `_meta["dev.appstrate/api"]` vendor extension ({@link apiCalls}).
   *                  `manifest.server` is undefined in this case.
   *
   * Note: api_call is ORTHOGONAL to `sourceKind` — a `"local"`/`"remote"`
   * integration can also carry {@link apiCalls} entries.
   */
  sourceKind: "local" | "remote" | "none";
  /** Validated `type: integration` manifest (server, auths). */
  manifest: {
    name: string;
    version: string;
    /**
     * MCP server to spawn/connect. Optional on the spawn spec: the
     * resolver omits it for serverless integrations (`source.kind: "none"`,
     * no `server`), which expose only their `api_call` tool(s) (if any). The
     * sidecar skips spawn entirely for such specs.
     *
     * NOTE: `server.type` here carries the AFPS `source.server.type` value
     * (`node|python|binary|uv`) for local sources only. For remote sources
     * (`sourceKind === "remote"`) it is omitted — the spawn-mode dispatch
     * uses {@link IntegrationSpawnSpec.sourceKind}, NOT `server.type`.
     */
    server?: {
      /**
       * Runner type, sourced from the integration's `source.server.type`
       * (`node|python|binary|uv`) or the Appstrate `_meta` runtime override. Omitted for remote
       * sources.
       */
      type?: string;
      /**
       * Path (relative to bundle root) of the spawned server's entry. AFPS
       * §7.1 calls this field `entry_point` — snake_case on the wire and on
       * the spawn spec, as in the manifest the spawn-resolver reads.
       */
      entry_point?: string;
      /**
       * The CONCRETE integration version this run froze at kickoff. The
       * sidecar forwards it to
       * `GET /internal/integration-bundle/:scope/:name?version=…` so the
       * runnable BYTES come from the SAME version as the manifest the
       * spawn-resolver read — no manifest/bytes version skew. Omitted for
       * system integrations — the byte route serves those from the in-memory
       * boot registry by id alone — for a run or connect on an unpublished draft (no frozen
       * version exists; the bytes come from the draft) — and for remote/serverless integrations.
       */
      version?: string;
      /**
       * Remote MCP endpoint URL. Required when
       * {@link IntegrationSpawnSpec.sourceKind} is `"remote"`, unless the
       * integration is bound to the runtime ({@link platformEndpoint}). The sidecar
       * opens a Streamable HTTP MCP client against this URL instead of
       * spawning a runner. Mutually exclusive with `entry_point` (enforced
       * by `integrationManifestSchema`).
       */
      url?: string;
      /**
       * Set for an integration bound to the runtime that executes the run
       * (`isRuntimeBoundIntegration`, `@appstrate/core/integration`), in place
       * of {@link url}: the sidecar opens the platform's run MCP server
       * (`{platformApiUrl}/internal/mcp`) and authenticates with the run token.
       */
      platformEndpoint?: true;
      /**
       * AFPS §7.1 — remote MCP transport selector, mirroring the manifest's
       * `source.remote.transport` enum. REQUIRED for remote sources: the
       * sidecar dispatches on it and hard-fails on anything that is not one
       * of the two values, an absent one included. Optional in TypeScript
       * only because this `server` bag is the collapsed union of the local /
       * remote / serverless shapes (same reason as `url` above) — it is
       * omitted for local and serverless sources, where it means nothing.
       */
      transport?: "streamable-http" | "sse";
    };
  };
  /**
   * Generic credential-injecting HTTP tool(s), one per auth opted into the
   * `_meta["dev.appstrate/api"]` vendor extension AND selected by the agent.
   * Orthogonal to {@link sourceKind} — populated for `local`/`remote`/`none`
   * alike. For each entry the sidecar registers a `{namespace}__{toolName}`
   * tool that proxies an arbitrary upstream request bounded by the auth's
   * `authorized_uris` (see {@link ApiCallSpec.authorizedUris}), injecting the resolved auth's
   * credential header via the same machinery as `delivery.http`.
   *
   * A single opted-in auth → `toolName: "api_call"`; multiple →
   * `toolName: "api_call__{authToken}"` per entry (bounded independently of
   * the full {@link ApiCallSpec.authKey}).
   *
   * Credentials are NOT inlined here — the sidecar reads them from the
   * `/internal/integration-credentials` surface (same as MITM / remote
   * HTTP) so a leaked env var can't surface a live token. Omitted when the
   * integration exposes no api_call tool (or the agent selected none).
   */
  apiCalls?: readonly ApiCallSpec[];
  /**
   * Env vars to inject on the spawned subprocess. Resolved from
   * `manifest.auths.{key}.delivery.env` by the platform — values are
   * the live OAuth access_token / API key. Sensitive: never logged.
   */
  spawnEnv: Record<string, string>;
  /**
   * AFPS §7.6 — `delivery.files` mounts. The sidecar materialises each
   * entry into the runner's filesystem at the declared absolute path with the
   * declared POSIX `mode` (default `"0400"`). `content_b64` is the rendered
   * file body (the `{$credential.<field>}` template applied to the credential
   * bag) base64-encoded so binary cert/key material survives the JSON wire.
   *
   * Sensitive (the bytes are the live credential material) — never logged.
   * Omitted when no auth declares `delivery.files`. Used primarily for `mtls`
   * (client cert + key) but available for any auth type whose credential is
   * naturally a file (custom auth, GCP service-account JSON, …).
   *
   * Schema: `<absolute-posix-path>: { content_b64, mode }`. The path key MUST
   * be absolute, MUST NOT contain `..` segments, and MUST NOT collapse to `/`
   * (enforced by the resolver via {@link isSafeDeliveryFilePath} — manifests
   * declaring an unsafe path are skipped with a warning).
   */
  fileMounts?: Record<string, { content_b64: string; mode: string }>;
  /**
   * Per-auth `delivery.http` metadata. The sidecar starts a
   * per-connection MITM HTTPS proxy and uses these plans to apply the shared
   * header-prefix and caller-override policy on every upstream request whose
   * URL matches an `authorizedUris` pattern of the matching auth.
   *
   * Sensitive (`value` carries the live OAuth access_token / API key);
   * never logged. Omitted when the integration has no `delivery.http`
   * auths — those integrations stay on the env-delivery-only path.
   */
  httpDeliveryAuths?: Record<string, HttpDeliveryAuthSpec>;
  /**
   * Local runner egress policy, enforced by the one listener (MITM or
   * CONNECT) the sidecar hands the runner as `HTTPS_PROXY`, its only way out.
   * Absent = no egress route; empty with `allowAllUris: false` = deny-all.
   * `declaredUris`: the manifest's own list; only a host it names literally skips the floor.
   */
  egress?: { authorizedUris: string[]; declaredUris: string[]; allowAllUris: boolean };
  /**
   * R8a defensive filter — names from `manifest.hidden_tools` (AFPS
   * §3.4 / `integration.schema.json`). Install-time validation already
   * subtracts these from the agent's tool catalog via
   * {@link resolveIntegrationToolCatalog}, so in the happy path the
   * sidecar's allowlist never references a hidden name. The sidecar
   * applies the same filter at runtime as a belt-and-suspenders guard
   * against misconfigurations that bypass import-time validation
   * (test fixtures, direct DB writes, schema relaxations on disk).
   *
   * Empty / undefined = no extra filtering (the import-time catalog
   * resolution is the authoritative source).
   */
  hiddenTools?: readonly string[];
  /**
   * Names the space or the organization blocks. Excluded like {@link hiddenTools}, but reported as `blocked_in_space`
   * so the run says who withheld them. api_call / api_upload blocks never travel here: the
   * platform removes those capabilities from the spec.
   */
  blockedTools?: readonly string[];
  /**
   * Agent-declared MCP tool allowlist. When
   * non-undefined, restricts the set of tools the namespace advertises
   * via `tools/list`. Tools not in the allowlist are silently omitted
   * from `tools/list` and consequently unreachable via `tools/call`
   * (the agent's MCP client never learns of them, so they cannot be
   * named in a call; the sidecar's `McpHost` has no mapping for them
   * either, so a forged call would fail as an unknown tool). An empty
   * array surfaces no tool at all — which is not a supported end state:
   * the boot gate `assertIntegrationExposesTools` fails the run, and
   * publish/import refuse the manifest that produced it.
   *
   * Usually an array — the platform builds it from the EFFECTIVE selection:
   * `integrations_configuration[id].tools` when the agent declared one,
   * otherwise the integration's own `default_tools` (AFPS §4.4). An absent
   * agent selection does NOT default to `[]`.
   *
   * AFPS §4.4 wildcard — when the agent set `tools: "*"` (and the
   * integration declares `allow_undeclared_tools: true`, §7.8) the
   * platform emits `undefined` here. The sidecar's `McpHost.register`
   * treats undefined as "no allowlist" and surfaces every tool the
   * upstream advertises — forward-compatible passthrough for remote MCP
   * servers that grow their surface between manifest republishes.
   */
  toolAllowlist?: readonly string[];
  /**
   * Fingerprints the space or the organization approved, per gated tool: every selected tool holding an approval
   * (declared or not, closed or open catalog), and every selected tool the manifest does not
   * declare on a closed catalog (`allow_undeclared_tools` absent). The sidecar offers such a tool
   * only when its listed definition hashes to one of them; an empty array means none is approved.
   * A tool absent from the map is not gated.
   */
  approvedToolFingerprints?: Record<string, string[]>;
  /**
   * connect.tool substrate — `runAt: "run-start"` acquisition (P2). When
   * set, the integration's session is NOT pre-resolved at spawn: only the
   * login secret (`inputs`) was stored at dashboard connect. The sidecar
   * mints the session at boot by calling the integration's `login` MCP tool
   * via `runConnectLogin`, substituting `inputs` proxy-side. After capture,
   * the integration's MITM source injects the session header for the rest
   * of the run.
   *
   * `inputs` is the decrypted login-secret plane — sidecar-only, same trust
   * level as {@link spawnEnv} (travels in `INTEGRATIONS_TO_SPAWN_JSON`).
   * Never logged. The login tool is excluded from {@link toolAllowlist} so
   * the agent can never invoke it directly.
   */
  connectLogin?: {
    /** MCP tool name from `auths.{key}.connect.tool`. */
    toolName: string;
    /** Declared injectable outputs (`connect.produces`) — runner validates against this. */
    produces?: readonly string[];
    /** Auth key the captured session maps to. */
    authKey: string;
    /** Auth type (`custom`, `oauth2`, …) — drives delivery defaults. */
    authType: string;
    /** URL allowlist carried onto the captured session. */
    authorizedUris: readonly string[];
    /** Manifest `delivery.http` block used to render the session header. */
    deliveryHttp: ManifestDeliveryHttp;
    /** Connection variables (AFPS §7.12) for `{$variable.<name>}`. */
    variables: Record<string, string>;
    /** Decrypted login secret — sidecar-only, used for proxy-side substitution. */
    inputs: Record<string, string>;
    /**
     * Upstream status codes that trigger a mid-run re-login (from
     * `auths.{key}._meta["dev.appstrate/connect"].reauth_on`). When an upstream
     * returns one of these for a request using the captured session, the
     * sidecar re-runs the login tool to mint a fresh session and retries the
     * request once. Omitted when the manifest didn't declare `reauth_on` —
     * the sidecar defaults to `[401]`.
     */
    reauthOn?: number[];
  };
  /**
   * Per-run shared workspace mount declared on the local integration's
   * `_meta["dev.appstrate/workspace"]`. Opt-in: omitted
   * when the integration didn't declare it (the runner has no access
   * to the agent's filesystem — the historical default and current
   * behaviour for every system integration).
   *
   * When present, the sidecar's integration runtime adapter mounts the
   * per-run shared workspace (Docker volume in tier 3, host directory
   * in tier 0-2) at `mount` inside the runner with the requested
   * `access` mode. The actual workspace handle (volume name / host
   * path) travels separately via `WORKSPACE_HANDLE_JSON` on the
   * sidecar's env so a single workspace can back N opt-in runners +
   * the agent without each spec carrying a redundant copy.
   *
   * Only meaningful for `sourceKind: "local"` — remote MCP servers
   * have no runner to mount into; serverless (`source.kind: "none"`)
   * integrations have no runner either. The spawn resolver silently
   * drops this field for non-local sources.
   */
  workspaceMount?: {
    /** Absolute POSIX path inside the runner. Validated by `getMcpServerWorkspaceMount`. */
    readonly mount: string;
    /** `"rw"` allows writes; `"ro"` is the least-privilege default. */
    readonly access: "ro" | "rw";
  };
}

/** Bounds of the tools-observed report body: the sidecar caps to them, the platform refuses past them. */
export const OBSERVED_TOOLS_MAX_COUNT = 500;
export const OBSERVED_TOOLS_MAX_BYTES = 1024 * 1024;

/** The name of an observed tool: bounded (MCP's own 128-character limit), non-empty. */
export const observedToolNameSchema = z.string().min(1).max(128);

/** One raw MCP descriptor as the platform can fingerprint it. */
export const observedToolSchema = z.looseObject({
  name: observedToolNameSchema,
  inputSchema: z.looseObject({ type: z.literal("object") }),
});

const strings = z.record(z.string(), z.string());
const uris = z.array(z.string());

/** Approved definitions the space may hold for one tool: the spawn spec's bound, enforced on write. */
export const MAX_APPROVED_FINGERPRINTS_PER_TOOL = 32;
/** A tool definition fingerprint: SHA-256 as 64 lowercase hex characters, as `toolDefinitionFingerprint` (`@appstrate/mcp-transport`) produces. */
export const toolFingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** The platform's per-connection launch contract, decoded before any integration is started. */
export const integrationSpawnSpecSchema = z.object({
  integrationId: z.string().min(1),
  namespace: z.string().min(1),
  connection: z
    .object({ id: z.string(), label: z.string(), accountId: z.string().nullable() })
    .optional(),
  sourceKind: z.enum(["local", "remote", "none"]),
  manifest: z.object({
    name: z.string(),
    version: z.string(),
    server: z
      .object({
        type: z.string().optional(),
        entry_point: z.string().optional(),
        version: z.string().optional(),
        url: z.string().optional(),
        platformEndpoint: z.literal(true).optional(),
        transport: z.enum(["streamable-http", "sse"]).optional(),
      })
      .optional(),
  }),
  apiCalls: z
    .array(
      z.object({
        authKey: z.string(),
        toolName: z.string(),
        authorizedUris: uris,
        allowAllUris: z.boolean().optional(),
        uploadProtocols: uris.optional(),
      }),
    )
    .optional(),
  spawnEnv: strings,
  fileMounts: z
    .record(z.string(), z.object({ content_b64: z.string(), mode: z.string() }))
    .optional(),
  httpDeliveryAuths: z
    .record(
      z.string(),
      z.object({
        authType: z.string(),
        headerName: z.string(),
        headerPrefix: z.string(),
        value: z.string(),
        allowServerOverride: z.boolean(),
        authorizedUris: uris,
        expiresAtEpochMs: z.number().nullable(),
      }),
    )
    .optional(),
  egress: z
    .object({ authorizedUris: uris, declaredUris: uris, allowAllUris: z.boolean() })
    .optional(),
  hiddenTools: uris.optional(),
  blockedTools: z.array(observedToolNameSchema).max(OBSERVED_TOOLS_MAX_COUNT).optional(),
  toolAllowlist: uris.optional(),
  approvedToolFingerprints: z
    .record(
      observedToolNameSchema,
      z.array(toolFingerprintSchema).max(MAX_APPROVED_FINGERPRINTS_PER_TOOL),
    )
    .refine((byTool) => Object.keys(byTool).length <= OBSERVED_TOOLS_MAX_COUNT, {
      message: `approvedToolFingerprints names more than ${OBSERVED_TOOLS_MAX_COUNT} tools`,
    })
    .optional(),
  connectLogin: z
    .object({
      toolName: z.string(),
      produces: uris.optional(),
      authKey: z.string(),
      authType: z.string(),
      authorizedUris: uris,
      deliveryHttp: deliverySchema.shape.http.unwrap(),
      variables: strings,
      inputs: strings,
      reauthOn: z.array(z.number()).optional(),
    })
    .optional(),
  workspaceMount: z.object({ mount: z.string(), access: z.enum(["ro", "rw"]) }).optional(),
}) satisfies z.ZodType<IntegrationSpawnSpec>;

export const integrationSpawnSpecsSchema = z.array(integrationSpawnSpecSchema);

/**
 * Discriminated union covering the two LLM auth modes the sidecar can serve:
 *
 *   - `oauth`: the no-forging OAuth path for subscription runs. The in-container
 *     Pi engine (`pi-ai`) emits the provider's own subscription request shape
 *     from its OAuth-shaped placeholder token; the sidecar fetches a fresh
 *     access token from the platform (`GET /internal/oauth-token/:credentialId`)
 *     and swaps the request bearer for it verbatim — no identity headers, no
 *     body transforms. There is deliberately no fingerprint-forging mode: the
 *     platform itself never synthesises a provider fingerprint.
 *   - `platform`: the upstream is the platform's metered LLM proxy, which holds
 *     the credential; the sidecar's run token authorises the run's inference.
 *
 * The model-alias swap ({@link ModelSwap}) exists on the `platform` mode only.
 * Aliases are rejected for oauth-subscription providers (at alias creation and
 * again at run launch) so the oauth path stays a pure bearer-swap.
 */
export type LlmProxyConfig = LlmProxyOauthConfig | LlmProxyPlatformConfig;

/**
 * Canonical wire-format identifier for every LLM model provider Appstrate
 * proxies to. Lives here (in core) so that the sidecar runtime, the
 * platform's model-provider registry, and the OAuth token cache all reference
 * a single source of truth — drift between the three makes 401s
 * surface as "unknown apiShape" rather than a real auth failure.
 *
 * `pi-messages` is pi-ai's own vendor-neutral protocol rather than a vendor's:
 * an aliased run's container speaks it, so no vendor-shaped request or response
 * crosses into the container. See `docs/architecture/MODEL_ALIASES.md`.
 */
export const MODEL_API_SHAPES = [
  "pi-messages",
  "anthropic-messages",
  "openai-completions",
  "openai-responses",
  "openai-codex-responses",
  "mistral-conversations",
] as const;

/**
 * The runtime array above is the single source; the type is derived from it.
 *
 * This used to be a bare type union, which left consumers needing a runtime
 * list to hand-mirror it. `runtime-pi/env.ts` did, guarded by
 * `satisfies readonly ModelApiShape[]` — but `satisfies` only proves each
 * listed member is valid, never that the list is COMPLETE. Adding a shape here
 * and wiring the platform to emit it therefore typechecked green everywhere
 * and then failed every run at container boot with `MODEL_API: unknown api`.
 * Deriving the type from the array removes the mirror instead of policing it.
 */
export type ModelApiShape = (typeof MODEL_API_SHAPES)[number];

/**
 * The part of a Pi registry record that shapes requests, beyond the values the
 * platform resolves. Pi's own vocabulary, read by the Pi SDK alone.
 */
export interface PiModelDialect {
  name: string;
  thinkingLevelMap?: Record<string, string | null>;
  compat?: Record<string, unknown>;
}

const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** A shape check: the vocabulary is Pi's and is not read. */
export function isPiModelDialect(value: unknown): value is PiModelDialect {
  if (!isJsonObject(value) || typeof value.name !== "string" || value.name.length === 0) {
    return false;
  }
  const levels = value.thinkingLevelMap;
  const levelsOk =
    levels === undefined ||
    (isJsonObject(levels) &&
      Object.values(levels).every((level) => level === null || typeof level === "string"));
  return levelsOk && (value.compat === undefined || isJsonObject(value.compat));
}

/**
 * Model-alias swap (LLM-gateway alias pattern). Present only for model aliases.
 * The agent container is handed the public `alias` as its `MODEL_ID`, so every
 * inference request arrives with `model: <alias>`. The sidecar rewrites it to
 * `<real>` before forwarding upstream, and rewrites the upstream's echoed
 * `model: <real>` back to `<alias>` on the way out — including each streaming
 * chunk. The agent therefore only ever sees the alias; the real backing id
 * stays inside the sidecar (and the platform's private usage ledger).
 *
 * Matching is by exact value at the known JSON locations (top-level `model`,
 * and `message.model` for Anthropic `message_start`), never a blind string
 * replace — so a model id mentioned inside generated content is never clobbered.
 */
export interface ModelSwap {
  /** Public alias id the agent sends (its `MODEL_ID`). */
  alias: string;
  /** Real upstream model id forwarded to the provider. */
  real: string;
  /**
   * Protocol the CLIENT of this boundary speaks (`pi-messages` for an aliased
   * run's container). Never inferred from {@link backingApiShape}.
   */
  clientApiShape: ModelApiShape;
  /* The sidecar's inbound allowlist keys on THIS field; keying it on
     `backingApiShape` would refuse every aliased call. */
  /**
   * Protocol this boundary speaks UPSTREAM; differs from {@link clientApiShape}
   * when it terminates and re-originates. Never reaches the agent container.
   */
  backingApiShape: ModelApiShape;
  /**
   * Catalog the sidecar rebuilds the real pi-ai `Model` record from. Required
   * exactly when `clientApiShape !== backingApiShape`; enforced at sidecar boot.
   */
  backing?: ModelSwapBacking;
}

/**
 * Backing model catalog, private to the platform↔sidecar channel and never
 * emitted into the agent container — only what a pi-ai `Model` record needs.
 */
export interface ModelSwapBacking {
  /**
   * Pi provider key of the real vendor, or `null` for a gateway Pi keeps no
   * record of. Names the provider the sidecar re-originates through; the
   * container never sees it.
   */
  providerId: string | null;
  /** The backing's Pi dialect; `null` when Pi keeps no record of it. */
  dialect: PiModelDialect | null;
  /** Whether the backing supports extended thinking; absent = it does not. */
  reasoning?: boolean;
  /** Input modalities the backing accepts — pi-ai gates image content on them. */
  input: ReadonlyArray<string>;
}

/** Platform mode — see {@link LlmProxyConfig}. No provider credential. */
export interface LlmProxyPlatformConfig {
  authMode: "platform";
  /** Protocol of the run's model — selects the proxy route. */
  apiShape: ModelApiShape;
  /** The model's own endpoint, never dialed: pi-ai derives vendor dialect from it. */
  baseUrl: string;
  /** Set for model aliases — rewrite `model` alias↔real in req/resp. See {@link ModelSwap}. */
  modelSwap?: ModelSwap;
}

/**
 * OAuth mode — the no-forging path for oauth-subscription runs. The in-container
 * Pi engine (`pi-ai`) emits the provider's own subscription request shape from
 * the OAuth-shaped placeholder token it was given (headers, beta flags,
 * user-agent — request-shape fidelity is delegated to Pi).
 *
 * The sidecar forges nothing. It only resolves a fresh access token from the
 * platform and swaps the request bearer for it verbatim (`applyOauthBearerSwap`)
 * — every other header and the body pass through untouched. There is no forging
 * fallback: the platform itself never synthesises a provider fingerprint. There
 * is also no `modelSwap`: model aliases are rejected for oauth-subscription
 * providers, so this mode never rewrites the body.
 */
export interface LlmProxyOauthConfig {
  authMode: "oauth";
  /** Fallback base URL — the sidecar prefers `baseUrl` returned by the platform's token endpoint. */
  baseUrl: string;
  /** ID of the `model_provider_credentials` row backing this OAuth connection. */
  credentialId: string;
}

/**
 * Wire-format response from the platform's `GET /internal/oauth-token/:credentialId`
 * (and `POST .../refresh`) endpoint. Carries only the fields that change per
 * refresh — provider invariants (baseUrl, providerId) live in
 * {@link LlmProxyOauthConfig}, which the sidecar already received at boot.
 * Snake_case at the JSON boundary (RFC 6749 `access_token`); `expiresAt` is a
 * universal-carve-out name. Both sides map it to their own camelCase TS type.
 */
export interface OAuthTokenResponse {
  access_token: string;
  /** Epoch milliseconds. `null` when expiry is unknown — sidecar treats this as "always refresh". */
  expiresAt: number | null;
  /**
   * Abstract account/tenant identifier surfaced by the integration's
   * `extractTokenIdentity` hook (used at connect time for required-claim
   * validation). Omitted — never `null` — when the provider surfaced none.
   * Not forwarded as an upstream header by the platform.
   */
  account_id?: string;
}

/**
 * Refresh lead time (epoch-ms): proactively refresh an OAuth access token when
 * its remaining lifetime drops below this threshold. Both the platform's
 * `resolveOAuthTokenForSidecar` and the sidecar's `OAuthTokenCache` honor this
 * value — keeping them in sync is critical: if the sidecar caches a token as
 * "fresh" while the platform considers it stale, the agent path 401s exactly
 * when the token expires.
 */
export const OAUTH_REFRESH_LEAD_MS = 5 * 60_000;

/**
 * How long a subscription token read from the platform is reused before it is read again, by the
 * sidecar's `OAuthTokenCache` and the platform's own run loop alike. A token another run or the
 * chat rotated reaches every holder within this interval, so none of them answers the provider's
 * 401 for it with a refresh that spends the rotated refresh token.
 */
export const OAUTH_TOKEN_REREAD_MS = 30_000;

/**
 * How long a run's remote integration may take to connect and list its tools, whichever process
 * hosts the run's loop: the sidecar beside a container, or the platform itself.
 */
export const REMOTE_INTEGRATION_CONNECT_DEADLINE_MS = 30_000;

/**
 * Whether a failure of the platform's OAuth token endpoint (`/internal/oauth-token/…`) is final:
 * the credential is dead and needs reconnecting (410). Any other failure only means no token
 * could be had now; the credential stays usable and the model call may be retried.
 */
export function isDeadOAuthCredentialStatus(status: number): boolean {
  return status === 410;
}

/** The `cause` extension member (RFC 9457 §3.2) of the internal credential endpoints' 410/502. */
export const CREDENTIAL_FAILURE_CAUSES = [
  "connection_flagged",
  "refresh_token_revoked",
  "refresh_token_missing",
  "refresh_failures_exhausted",
  "unrefreshable",
  "credentials_undecryptable",
  "upstream_transient",
  "discovery_transient",
  "connection_changed",
  "oauth_client_rejected",
  "oauth_request_misconfigured",
] as const;

export type CredentialFailureCause = (typeof CREDENTIAL_FAILURE_CAUSES)[number];

/** The causes that flip a credential to `needs_reconnection`: the subset of the above that kills one. */
export const CREDENTIAL_DEATH_CAUSES = [
  "refresh_token_revoked",
  "refresh_token_missing",
  "refresh_failures_exhausted",
  "unrefreshable",
  "credentials_undecryptable",
] as const satisfies readonly CredentialFailureCause[];

export type CredentialDeathCause = (typeof CREDENTIAL_DEATH_CAUSES)[number];

/**
 * Prefix the sidecar's connect-login puts on the ONE error class written for
 * the person logging in: an `isError: true` CallToolResult from the
 * integration's own login tool ("wrong password", "MFA required", "captcha").
 *
 * Shared for the same reason as `OAUTH_REFRESH_LEAD_MS` above — the producer
 * (`runtime-pi/sidecar/connect-login.ts`) and the consumer
 * (`apps/api/src/services/connect/connect-run-launcher.ts`) sit on opposite
 * sides of the container boundary and must agree exactly. Unlike the
 * `APPSTRATE_CONNECT_RESULT:` / `APPSTRATE_CONNECT_ERROR:` sentinels, a
 * mismatch here fails SILENTLY: the launcher stops recognising the marker, and
 * every login rejection degrades back to the opaque `500` it exists to replace,
 * with nothing in the logs saying a string drifted.
 */
export const CONNECT_LOGIN_TOOL_ERROR_PREFIX = "connect-login: login tool reported an error";

/**
 * One ordered, human-readable line in the integration boot trail. The sidecar
 * (which owns the per-phase timings) formats the message; the agent relays it
 * verbatim into the run-event pipeline as an `appstrate.progress` breadcrumb so
 * it lands in `run_logs` for dashboard observability. `data` carries the same
 * facts in structured form for machine consumers.
 */
export interface IntegrationBootBreadcrumb {
  /** e.g. `"@appstrate/bun-toolkit: spawn 120ms · connect 70ms · ready"`. */
  message: string;
  /** Maps to the `run_logs` level on the emitted `appstrate.progress` event. */
  level: "info" | "warn" | "error";
  /** Structured fields (integrationId, durationMs, …) — persisted on the log row. */
  data?: Record<string, unknown>;
}

/** Why a tool the agent selected is not callable in this run. */
export const UNAVAILABLE_TOOL_REASONS = [
  "not_listed",
  "hidden_tools",
  "blocked_in_space",
  "definition_not_approved",
  "name_collision",
] as const;
export type UnavailableToolReason = (typeof UNAVAILABLE_TOOL_REASONS)[number];
/** A selected tool this run cannot call, with the reason. */
export interface UnavailableTool {
  name: string;
  reason: UnavailableToolReason;
}

/**
 * Result of the sidecar's integration boot pass, fetched by the agent from
 * `GET /integrations/boot-report` after the MCP handshake. The agent emits the
 * {@link IntegrationBootBreadcrumb}s for observability and, when `ok` is false,
 * fails the run — the platform principle "an integration that didn't launch as
 * declared aborts the run, every tier".
 */
export interface IntegrationBootReport {
  /** False when any declared integration failed to boot — the agent aborts the run. */
  ok: boolean;
  /** Count of spawn specs in `INTEGRATIONS_TO_SPAWN_JSON` — one per bound connection. */
  declaredConnections: number;
  /** Runtime adapter that ran the integrations (`"process"` | `"docker"` | `"none"`). */
  adapter: string;
  /** Per-connection success — one entry per spawn spec. */
  spawned: Array<{
    integrationId: string;
    namespace: string;
    /** Tells apart N entries sharing `integrationId` + `namespace`. */
    connectionLabel?: string;
    toolCount: number;
    /** Selected tools this connection does not expose, with the reason. */
    unavailableTools?: UnavailableTool[];
  }>;
  /**
   * Per-connection failure — the error that prevented spawn/connect/register,
   * OR the boot-contract violation of registering zero callable tools (a
   * declared integration that exposes nothing did not launch as declared).
   */
  failed: Array<{
    integrationId: string;
    /** Absent on the whole-boot `integrationId: "*"` entry and on a spec binding no connection. */
    connectionLabel?: string;
    error: string;
  }>;
  /** Ordered per-phase breadcrumbs for the run-log boot trail. */
  breadcrumbs: IntegrationBootBreadcrumb[];
}

/** A credential's revision as a credentials payload carries it (`credential_revision`). */
export const credentialRevisionSchema = z.string().regex(/^[0-9a-f]{16}$/);

/** Most records one `POST /internal/integration-calls` takes. */
export const INTEGRATION_CALLS_MAX_PER_BATCH = 100;

/**
 * Hard bound on a record's text fields. The platform truncates to the columns' own caps: a long
 * value is stored cut, never a reason to refuse the batch.
 */
const MAX_INTEGRATION_CALL_TEXT = 2048;

/** The failure codes after dispatch a sidecar reports as an outcome: the platform proxy's own. */
export const DISPATCHED_FAILURE_CODES = [
  "unauthorized_target",
  "blocked_target",
  "upstream_unresolvable",
  "upstream_unreachable",
  "upstream_timeout",
] as const;

/**
 * One upstream call on the wire of `POST /internal/integration-calls` (snake_case). strict:
 * the platform refuses a field it does not know, so the sidecar builds its records from this type.
 */
export const integrationCallRecordSchema = z
  .strictObject({
    /** Minted by the sidecar: with the run, the key a retried batch is deduplicated on. */
    call_id: z.uuid(),
    /** When the upstream call started (RFC 3339). */
    called_at: z.iso.datetime({ offset: true }),
    integration_id: z.string().min(1).max(214),
    /** NULL for an integration that binds no connection (unauthenticated, AFPS §7.2). */
    connection_id: z.uuid().nullable(),
    /** An HTTP method token (RFC 9110 §9.1). */
    method: z
      .string()
      .max(MAX_INTEGRATION_CALL_TEXT)
      .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/),
    /**
     * Never a credential value (`{{field}}` in its place). NULL: an operation of a local MCP
     * server, whose upstream requests the sidecar does not see.
     */
    host: z
      .string()
      .min(1)
      .max(MAX_INTEGRATION_CALL_TEXT)
      .regex(/^[^\s\p{Cc}]+$/u)
      .nullable(),
    /**
     * The upstream's HTTP status, or the sidecar's failure code after dispatch. Any three-digit
     * status an upstream answers (some answer outside 1xx-5xx, e.g. 999).
     */
    outcome: z.union([z.string().regex(/^[0-9]{3}$/), z.enum(DISPATCHED_FAILURE_CODES)]),
    duration_ms: z.int().min(0).max(2_147_483_647),
    /** Set only on a record that ends the connection's rejection streak. */
    credential_revision: credentialRevisionSchema.optional(),
    /** Set only on a 403 `insufficient_scope` through a connection: the scopes the challenge named. */
    required_scopes: z.array(scopeTokenSchema).min(1).max(MAX_REQUIRED_SCOPES).optional(),
  })
  .refine(
    (call) =>
      call.credential_revision === undefined ||
      (call.connection_id !== null && /^2[0-9]{2}$/.test(call.outcome)),
    {
      message: "`credential_revision` ends a streak: only on a 2xx outcome through a connection.",
      path: ["credential_revision"],
    },
  )
  .refine(
    (call) =>
      call.required_scopes === undefined || (call.connection_id !== null && call.outcome === "403"),
    {
      message:
        "`required_scopes` names a step-up demand: only on a 403 outcome through a connection.",
      path: ["required_scopes"],
    },
  );
export type IntegrationCallRecord = z.infer<typeof integrationCallRecordSchema>;

/** Body of `POST /internal/integration-calls`. */
export const integrationCallsBodySchema = z.strictObject({
  calls: z.array(integrationCallRecordSchema).min(1).max(INTEGRATION_CALLS_MAX_PER_BATCH),
});

/** Body of `POST /internal/integration-credentials/:scope/:name/tools-observed`. */
export const toolsObservedSchema = z
  .strictObject({
    /**
     * The descriptors as the server returned them, each judged on its own: a malformed one is
     * dropped (the listing counts as truncated) and never refuses the report, which also carries the
     * run's unavailable tools. The platform fingerprints the rest itself. Absent for a local
     * integration, whose server's catalog is no listing of a remote one: only `unavailable` counts.
     */
    tools: z.array(z.unknown()).max(OBSERVED_TOOLS_MAX_COUNT).optional(),
    /** Whether the listing was cut short; meaningful only with `tools`. */
    truncated: z.boolean().optional(),
    unavailable: z
      .array(
        z.strictObject({ name: observedToolNameSchema, reason: z.enum(UNAVAILABLE_TOOL_REASONS) }),
      )
      .max(OBSERVED_TOOLS_MAX_COUNT),
  })
  .refine((body) => (body.tools === undefined) === (body.truncated === undefined), {
    message: "`truncated` qualifies `tools`: send both or neither",
    path: ["truncated"],
  });
export type ToolsObservedBody = z.infer<typeof toolsObservedSchema>;
