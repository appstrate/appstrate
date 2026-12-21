// SPDX-License-Identifier: Apache-2.0

/**
 * Shared sidecar configuration types.
 *
 * Defined in @appstrate/core so that both the platform (apps/api) and
 * the sidecar (sandbox/sidecar) reference a single source of truth
 * for the wire-level shape they exchange: the environment variables a
 * sandbox backend starts the sidecar with, and its control port.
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
 * Header the platform stamps on every request to a sidecar's control port
 * (every route but `/health`), carrying {@link SidecarConfig.sidecarAuthToken}.
 */
export const SIDECAR_AUTH_HEADER = "x-appstrate-sidecar-auth";

/**
 * The call-journal shutdown budget, one margin at each step so every wait outlasts the one inside
 * it: the sidecar's drain gives up first, a `POST /calls/flush` wait ends after it, and the
 * sandbox backends' SIGTERM grace ends after both.
 */
export const CALL_JOURNAL_DRAIN_DEADLINE_MS = 4_000;
export const CALL_JOURNAL_FLUSH_TIMEOUT_MS = CALL_JOURNAL_DRAIN_DEADLINE_MS + 500;
export const SIDECAR_SIGTERM_GRACE_SECONDS = Math.ceil(
  (CALL_JOURNAL_FLUSH_TIMEOUT_MS + 500) / 1000,
);

/**
 * Sidecar runtime configuration. The sidecar process reads this from its
 * own environment at boot and uses it for the lifetime of the run. The
 * platform sends every field as an env var when starting the sidecar.
 */
export interface SidecarConfig {
  runToken: string;
  /**
   * Per-sandbox secret the platform presents on {@link SIDECAR_AUTH_HEADER} to
   * reach the sidecar's control port.
   *
   * NOT {@link runToken} and carries none of its authority: it authenticates
   * "I am the platform talking to this sandbox" and nothing else.
   *
   * It exists because the per-run Docker network is NOT a boundary between the
   * platform and the runners: `integration-runtime-adapter-docker.ts` attaches
   * every third-party integration runner to the same bridge and hands it
   * `http://sidecar:<port>`. Without this token a `source.kind: "local"`
   * integration could call every other integration's tools, or read the
   * workspace, with one `curl`.
   *
   * Absent ⇒ the sidecar cannot authenticate anyone and answers 401 on the
   * whole control port (`/health` excepted). There is no unauthenticated
   * fallback.
   */
  sidecarAuthToken?: string;
  platformApiUrl: string;
  /**
   * Upstream model's total context window (tokens). When set, the sidecar's
   * {@link TokenBudget} adds a pre-flight guard: a runner result whose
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
 * Platform → sandbox backend spawn-boundary spec. Unlike
 * {@link SidecarConfig}, it carries no `platformApiUrl`: intentionally, because
 * each sandbox backend resolves it from its own context (Docker network
 * detection for the docker backend, the host's address for a VM) right
 * before starting the sidecar. Letting callers supply a URL here would
 * duplicate that resolution and let the two answers drift apart.
 */
export interface SidecarLaunchSpec {
  runToken: string;
  /**
   * See {@link SidecarConfig.sidecarAuthToken}. Minted per sandbox by the
   * platform, which keeps it to call the sidecar, and handed to the sidecar
   * here (→ its `SIDECAR_AUTH_TOKEN` env var).
   */
  sidecarAuthToken?: string;
  /**
   * The instance's upstream egress proxy (`PROXY_URL`), handed to the sidecar as `PROXY_URL`.
   * Absent: no upstream proxy.
   */
  proxyUrl?: string;
  /** See {@link SidecarConfig.modelContextWindow}. */
  modelContextWindow?: number;
  /** See {@link SidecarConfig.modelMaxTokens}. */
  modelMaxTokens?: number;
  /**
   * Integrations to bootstrap inside the sidecar. Each entry
   * declares an `type: integration` AFPS package the agent depends on —
   * the sidecar extracts the bundle, spawns the integration's MCP
   * server, and multiplexes its tools onto its `/mcp` surface.
   * Empty / omitted = no integrations.
   *
   * Serialised by the sandbox backend as the
   * `INTEGRATIONS_TO_SPAWN_JSON` env var read by
   * `sandbox/sidecar/server.ts`.
   */
  integrations?: ReadonlyArray<IntegrationSpawnSpec>;
  /**
   * Connect-run mode (`runAt: "link"`). When set, the sidecar runs in
   * "connect mode": it boots the SINGLE integration carried in `integrations`,
   * runs its `login` MCP tool exactly once (`runConnectOnce`), and serves the
   * sealed result on `GET /connect/result` — its `/mcp` surface is never
   * started.
   *
   * Serialised by the sandbox backend as the `CONNECT_LOGIN_JSON` env var read by
   * `sandbox/sidecar/server.ts`. The value is the same single
   * {@link IntegrationSpawnSpec} (with its `connectLogin` block) that
   * `integrations` carries; it is sensitive (the `connectLogin.inputs` plane
   * is the decrypted login secret) and never logged.
   */
  connectLoginSpec?: IntegrationSpawnSpec;
  /**
   * Connect-run result-channel key. Set only alongside
   * {@link connectLoginSpec}. A base64-encoded 32-byte AES-256 key the
   * launcher generates per connect-run and hands the sidecar (as the
   * `CONNECT_RESULT_KEY` env var) so the sidecar seals the captured
   * credential bundle it serves on `GET /connect/result`. The launcher
   * retains the key in-memory and opens the result — the key itself is never
   * serialized to the bundle, logged, or persisted. Same trust channel as
   * `connectLoginSpec` (both ride sidecar-spawn env). Omitted for non-connect
   * runs.
   */
  connectResultKey?: string;
  /**
   * The run's workspace as the sidecar's gateway (`/workspace/*`) reaches it. Absent = the run has
   * no workspace and every gateway route answers `409 no_workspace`. Serialised as
   * {@link SIDECAR_WORKSPACE_ENV}.
   */
  workspace?: SidecarWorkspace;
  /**
   * The run size, applied to the runner of the one spec carrying `sized: true` and to no other.
   * Absent = that runner keeps the default runner limits. Serialised as
   * {@link SIDECAR_RUNNER_RESOURCES_ENV}.
   */
  runnerResources?: SidecarRunnerResources;
  /**
   * `"given"`: every spec's `namespace` is the slot the platform allocated, and the sidecar refuses
   * a spec whose namespace `mcpNamespaceSlot` would change instead of re-slotting it. Absent: the
   * sidecar allocates the slots itself. Serialised as {@link SIDECAR_NAMESPACES_ENV}.
   */
  namespaces?: "given";
  /**
   * The lifetime the platform gives this sidecar, in seconds from its boot. At that deadline the
   * sidecar tears down what it started and exits, whether or not its platform is still alive.
   * Absent = no deadline. Serialised as {@link SIDECAR_MAX_LIFETIME_ENV}.
   */
  maxLifetimeSeconds?: number;
}

/**
 * Where the gateway reaches the run's workspace.
 *
 * - `docker-archive`: reads and writes through the engine's archive API
 *   (`GET`/`PUT /containers/{id}/archive`) on `container`, a holder container that mounts only
 *   `volume` at `root`; listings through the sidecar's read-only mount of the same volume
 *   ({@link SIDECAR_WORKSPACE_PIN_PATH}). The holder is expected never to start, to mount nothing
 *   but the volume, and to run with a read-only root filesystem. The engine resolves a symlink the
 *   runner planted in the volume inside the volume: a read or a write through one never lands
 *   outside the volume, possibly at another path of it, which the runner could have written anyway.
 * - `local`: a directory of the sidecar's own filesystem (the process adapter and tests).
 */
export type SidecarWorkspace =
  | { kind: "docker-archive"; container: string; volume: string; root: string }
  | { kind: "local"; root: string };

export const sidecarWorkspaceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("docker-archive"),
    container: z.string().min(1),
    volume: z.string().min(1),
    root: z.string().regex(/^\/[^\0]*$/),
  }),
  z.object({ kind: z.literal("local"), root: z.string().regex(/^\/[^\0]*$/) }),
]) satisfies z.ZodType<SidecarWorkspace>;

/** The run size the sized runner gets: memory in bytes, CPU in billionths of a CPU. */
export interface SidecarRunnerResources {
  memoryBytes: number;
  nanoCpus: number;
}

export const sidecarRunnerResourcesSchema = z.object({
  memoryBytes: z.number().int().positive(),
  nanoCpus: z.number().int().positive(),
}) satisfies z.ZodType<SidecarRunnerResources>;

/** Env var carrying {@link SidecarLaunchSpec.workspace} as JSON. */
export const SIDECAR_WORKSPACE_ENV = "SIDECAR_WORKSPACE_JSON";
/** Env var carrying {@link SidecarLaunchSpec.runnerResources} as JSON. */
export const SIDECAR_RUNNER_RESOURCES_ENV = "SIDECAR_RUNNER_RESOURCES_JSON";
/** Env var carrying {@link SidecarLaunchSpec.namespaces}. */
export const SIDECAR_NAMESPACES_ENV = "SIDECAR_NAMESPACES";
/** Env var carrying {@link SidecarLaunchSpec.maxLifetimeSeconds}, a positive whole number. */
export const SIDECAR_MAX_LIFETIME_ENV = "SIDECAR_MAX_LIFETIME_SECONDS";

/** Bounds of the workspace gateway, the same on every backend. */
export const WORKSPACE_GATEWAY_LIMITS = {
  /** Largest file `GET`/`PUT /workspace/file` moves, in bytes (`413` past it). */
  fileMaxBytes: 64 * 1024 * 1024,
  /** Longest path the gateway accepts, in UTF-8 bytes. */
  pathMaxBytes: 1024,
  /** Longest single path segment, in UTF-8 bytes (`NAME_MAX`). */
  segmentMaxBytes: 255,
  /** Deepest path the gateway accepts, and the deepest a recursive listing descends. */
  maxDepth: 32,
  /** Most entries one listing returns; past it the listing stops and says it was truncated. */
  listMaxEntries: 10_000,
  /**
   * Most bytes one listing's entries serialise to; past it the listing stops and says it was
   * truncated. 10 000 entries of the longest path fit in it, unless their names are made of
   * characters JSON escapes.
   */
  listMaxBytes: 12 * 1024 * 1024,
  /**
   * Longest one listing runs, in milliseconds; past it the listing stops and says it was
   * truncated. A listing reads names and sizes only (10 000 entries take tens of milliseconds), so
   * the bound is reached only on a slow disk or a directory tree built to be slow to walk.
   */
  listMaxMillis: 5_000,
  /**
   * Most listings in flight at once; past it `503 workspace_busy` with `Retry-After`. Their own
   * gate, apart from the transfers': a listing holds no file bytes, and a client listing while two
   * files move is not kept waiting on them.
   */
  listsMax: 2,
  /**
   * Most file reads and writes in flight at once; past it `503 workspace_busy` with `Retry-After`.
   * Each holds a few chunks of the file in the sidecar, and the sidecar runs in 256 MiB.
   */
  transfersMax: 2,
} as const;

/**
 * The container name of run `runId`'s sidecar, which is also how a platform running in a container
 * reaches its control port on their shared network (`http://<name>:8080`).
 */
export function sidecarContainerName(runId: string): string {
  return `appstrate-sidecar-${runId}`;
}

/**
 * The user every runner image runs as (`USER runner:runner`). What the sidecar hands a runner, and
 * what the workspace gateway creates, is owned by it, so the model's tools can change and delete it.
 */
export const RUNNER_USER = { uid: 1001, gid: 1001 } as const;

/**
 * Where a sandbox's sidecar container has its workspace volume mounted read-only: it keeps a
 * memory-backed volume mounted for the sandbox's life, and the workspace gateway lists through it
 * (`docker-archive`): names, types and sizes, read one directory at a time without following a
 * symlink and without opening anything but a directory. Reads and writes go through the engine's
 * archive API on the holder, never through it.
 */
export const SIDECAR_WORKSPACE_PIN_PATH = "/.appstrate-workspace-pin";

/** A byte count on the wire: a whole number JSON carries exactly. */
const byteCountSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/**
 * One entry of `GET /workspace/list`: `path` relative to the workspace root, `/`-separated;
 * `size` in bytes for a file, 0 for a directory.
 */
export const workspaceListEntrySchema = z.strictObject({
  path: z.string().min(1).max(WORKSPACE_GATEWAY_LIMITS.pathMaxBytes),
  type: z.enum(["file", "dir"]),
  size: byteCountSchema,
});
export type WorkspaceListEntry = z.infer<typeof workspaceListEntrySchema>;

/**
 * Body of `GET /workspace/list`, bounded as the gateway bounds it. `truncated` is set when a bound
 * stopped the listing.
 */
export const workspaceListResponseSchema = z.strictObject({
  entries: z.array(workspaceListEntrySchema).max(WORKSPACE_GATEWAY_LIMITS.listMaxEntries),
  truncated: z.literal(true).optional(),
});
export type WorkspaceListResponse = z.infer<typeof workspaceListResponseSchema>;

/** Body of `PUT /workspace/file`: the bytes stored. */
export const workspaceWriteResponseSchema = z.strictObject({ size: byteCountSchema });
export type WorkspaceWriteResponse = z.infer<typeof workspaceWriteResponseSchema>;

/** The `error` codes of the workspace gateway's failure answers. */
export const WORKSPACE_GATEWAY_ERROR_CODES = [
  "no_workspace",
  "invalid_path",
  "invalid_query",
  "length_required",
  "workspace_busy",
  "not_found",
  "not_a_file",
  "not_a_directory",
  "refused",
  "conflict",
  "too_large",
  "workspace_full",
  "incomplete_body",
  "backend_error",
] as const;
export type WorkspaceGatewayErrorCode = (typeof WORKSPACE_GATEWAY_ERROR_CODES)[number];

/**
 * Body of a workspace gateway failure (any status but `416`, which carries no body): its code,
 * and for some a message of the gateway's own words.
 */
export const workspaceGatewayFailureSchema = z.strictObject({
  error: z.enum(WORKSPACE_GATEWAY_ERROR_CODES),
  message: z.string().max(4096).optional(),
});
export type WorkspaceGatewayFailure = z.infer<typeof workspaceGatewayFailureSchema>;

/** States an integration goes through on `GET /integrations`. */
export const SIDECAR_INTEGRATION_STATES = ["starting", "ready", "failed"] as const;
export type SidecarIntegrationState = (typeof SIDECAR_INTEGRATION_STATES)[number];

/**
 * One spec of `GET /integrations`. `tools` (ready only) are the descriptors the sidecar exposes
 * under its namespace, each with the fingerprint of the RAW definition its server listed
 * (`toolDefinitionFingerprint`, `@appstrate/mcp-transport`), the one the platform's tool catalog
 * approves.
 */
export interface SidecarIntegrationReport {
  integration_id: string;
  namespace: string;
  connection_label?: string;
  state: SidecarIntegrationState;
  error?: string;
  tools?: Array<{ descriptor: Record<string, unknown> & { name: string }; fingerprint: string }>;
  unavailable_tools?: UnavailableTool[];
}

/** Body of `GET /integrations?wait_ms=`. */
export interface SidecarIntegrationsReport {
  integrations: SidecarIntegrationReport[];
}

/** Longest `wait_ms` the sidecar's long-poll routes honour. */
export const SIDECAR_LONG_POLL_MAX_MS = 30_000;

/** Body of `GET /connect/result?wait_ms=`: the sealed bundle, or the scrubbed failure. */
export type SidecarConnectResult = { sealed: string } | { error: string };

export const sidecarConnectResultSchema = z.union([
  z.object({ sealed: z.string().min(1) }).strict(),
  z.object({ error: z.string() }).strict(),
]) satisfies z.ZodType<SidecarConnectResult>;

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
   * namespace); `label` is the `connection` selector value. Absent where nothing is injected: a
   * connect run, an unauthenticated integration (AFPS §7.2), an optional connection without one.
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
       * integration is bound to the runtime ({@link platformEndpoint}). The run
       * opens a Streamable HTTP MCP client against this URL instead of
       * spawning a runner. Mutually exclusive with `entry_point` (enforced
       * by `integrationManifestSchema`).
       */
      url?: string;
      /**
       * Set for an integration bound to the runtime that executes the run
       * (`isRuntimeBoundIntegration`, `@appstrate/core/integration`), in place
       * of {@link url}: the platform serves its tools to the run in-process.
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
   * The tool definitions a `local` integration's manifest declares (`source.server.tools` with an
   * `input_schema` on every entry), as the server's `tools/list` answers them. Read by the
   * platform to announce the tools before the sandbox starts; never sent to the sidecar. Absent
   * when the manifest does not declare every tool's schema.
   */
  declaredTools?: ReadonlyArray<{
    name: string;
    description?: string;
    inputSchema: Record<string, unknown>;
  }>;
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
  /**
   * `"proxy"`: the runner's outbound traffic goes through a forward proxy of its own on the
   * sidecar (private ranges, link-local and metadata addresses refused, the platform API not
   * exempt), chained to `SidecarLaunchSpec.proxyUrl` when set. From the manifest's
   * `_meta["dev.appstrate/runner"].network` (`requestsProxyNetwork`), which only a system package
   * may carry. Absent: the runner's egress is whatever `egress` / `httpDeliveryAuths` give it.
   */
  network?: "proxy";
  /**
   * The runner is the run's machine (`declaresSizedRunner`): it gets
   * `SidecarLaunchSpec.runnerResources`, and when it also mounts the workspace, the workspace is
   * its working directory.
   */
  sized?: true;
}

/**
 * Bounds of one integration's tools in the sidecar's readiness report (`GET /integrations`): at
 * most this many, their descriptors and fingerprints serialised within this many bytes. The
 * sidecar reports a tool past them as unavailable (`listing_too_large`); the platform refuses an
 * answer larger than they allow.
 */
export const OBSERVED_TOOLS_MAX_COUNT = 500;
export const OBSERVED_TOOLS_MAX_BYTES = 1024 * 1024;

/**
 * The name of an observed tool: bounded (MCP's own 128-character limit), non-empty, and without the
 * NUL character, which Postgres stores in no text.
 */
export const observedToolNameSchema = z
  .string()
  .min(1)
  .max(128)
  .refine((name) => !name.includes("\0"), { message: "a tool name holds no NUL character" });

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
  declaredTools: z
    .array(
      z.object({
        name: z.string(),
        description: z.string().optional(),
        inputSchema: z.record(z.string(), z.unknown()),
      }),
    )
    .optional(),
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
  network: z.literal("proxy").optional(),
  sized: z.literal(true).optional(),
}) satisfies z.ZodType<IntegrationSpawnSpec>;

export const integrationSpawnSpecsSchema = z.array(integrationSpawnSpecSchema);

/**
 * Canonical wire-format identifier for every LLM model provider Appstrate
 * proxies to. Lives here (in core) so that the platform's LLM proxy, its
 * model-provider registry, and the run loop all reference a single source of
 * truth — drift between them makes 401s surface as "unknown apiShape" rather
 * than a real auth failure.
 *
 * `pi-messages` is pi-ai's own vendor-neutral protocol rather than a vendor's:
 * an aliased run's loop speaks it, so no vendor-shaped request or response
 * reaches it. See `docs/architecture/MODEL_ALIASES.md`.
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
 * The runtime array above is the single source; the type is derived from it,
 * so a consumer needing the list reads the array rather than mirroring the type.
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
 * The run's loop is handed the public `alias` as its model id, so every
 * inference request arrives at the platform's LLM proxy with `model: <alias>`.
 * The proxy rewrites it to `<real>` before forwarding upstream, and rewrites
 * the upstream's echoed `model: <real>` back to `<alias>` on the way out —
 * including each streaming chunk. The model therefore only ever sees the
 * alias; the real backing id stays in the proxy (and the platform's private
 * usage ledger).
 *
 * Matching is by exact value at the known JSON locations (top-level `model`,
 * and `message.model` for Anthropic `message_start`), never a blind string
 * replace — so a model id mentioned inside generated content is never clobbered.
 */
export interface ModelSwap {
  /** Public alias id the run's loop sends. */
  alias: string;
  /** Real upstream model id forwarded to the provider. */
  real: string;
  /**
   * Protocol the CLIENT of this boundary speaks (`pi-messages` for an aliased
   * run's loop). Never inferred from {@link backingApiShape}.
   */
  clientApiShape: ModelApiShape;
  /**
   * Protocol this boundary speaks UPSTREAM; differs from {@link clientApiShape}
   * when it terminates and re-originates. Never reaches the run's loop.
   */
  backingApiShape: ModelApiShape;
  /**
   * Catalog the real pi-ai `Model` record is rebuilt from. Required exactly
   * when `clientApiShape !== backingApiShape`.
   */
  backing?: ModelSwapBacking;
}

/**
 * Backing model catalog, private to the platform and never handed to the
 * run's loop — only what a pi-ai `Model` record needs.
 */
export interface ModelSwapBacking {
  /**
   * Pi provider key of the real vendor, or `null` for a gateway Pi keeps no
   * record of. Names the provider the request is re-originated through; the
   * run's loop never sees it.
   */
  providerId: string | null;
  /** The backing's Pi dialect; `null` when Pi keeps no record of it. */
  dialect: PiModelDialect | null;
  /** Whether the backing supports extended thinking; absent = it does not. */
  reasoning?: boolean;
  /** Input modalities the backing accepts — pi-ai gates image content on them. */
  input: ReadonlyArray<string>;
}

/**
 * Refresh lead time (epoch-ms): proactively refresh an OAuth access token when
 * its remaining lifetime drops below this threshold. Every reader of a stored
 * OAuth token honours this one value (model-provider and integration token
 * resolvers, the refresh sweep), so none of them hands out a token another
 * considers stale.
 */
export const OAUTH_REFRESH_LEAD_MS = 5 * 60_000;

/**
 * How long a run's remote integration may take to connect and list its tools. The platform's run
 * loop connects it; a sidecar serves local integrations only.
 */
export const REMOTE_INTEGRATION_CONNECT_DEADLINE_MS = 30_000;

/**
 * Whether a failure to resolve a run's OAuth model token (`resolveRunOAuthToken`, the platform's
 * `services/model-providers/token-resolver.ts`) is final: the credential is dead and needs
 * reconnecting (410). Any other failure only means no token could be had now; the credential
 * stays usable and the model call may be retried.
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
 * Shared because the producer (`sandbox/sidecar/connect-login.ts`) and the
 * consumer (`apps/api/src/services/connect/connect-run-launcher.ts`) sit on
 * opposite sides of the sandbox boundary and must agree exactly. A mismatch
 * here fails SILENTLY: the launcher stops recognising the marker, and
 * every login rejection degrades back to the opaque `500` it exists to replace,
 * with nothing in the logs saying a string drifted.
 */
export const CONNECT_LOGIN_TOOL_ERROR_PREFIX = "connect-login: login tool reported an error";

/**
 * One ordered, human-readable line in the integration boot trail. Whoever boots
 * the integrations (and so owns the per-phase timings) formats the message,
 * meant for the run's transcript as a step, for dashboard observability. `data` carries the same
 * facts in structured form for machine consumers.
 */
export interface IntegrationBootBreadcrumb {
  /** e.g. `"@appstrate/bun-toolkit: spawn 120ms · connect 70ms · ready"`. */
  message: string;
  /** The level of the line. */
  level: "info" | "warn" | "error";
  /** Structured fields (integrationId, durationMs, …) — persisted on the log row. */
  data?: Record<string, unknown>;
}

/**
 * Why a tool the agent selected is not callable in this run. `listing_too_large`: its server
 * listed more tools, or larger descriptors, than one integration's readiness report carries
 * ({@link OBSERVED_TOOLS_MAX_COUNT}, {@link OBSERVED_TOOLS_MAX_BYTES}). `invalid_definition`: its
 * server listed a definition no run can serve (`readToolListPage`, `@appstrate/mcp-transport`).
 */
export const UNAVAILABLE_TOOL_REASONS = [
  "not_listed",
  "hidden_tools",
  "blocked_in_space",
  "definition_not_approved",
  "name_collision",
  "listing_too_large",
  "invalid_definition",
] as const;
export type UnavailableToolReason = (typeof UNAVAILABLE_TOOL_REASONS)[number];
/** A selected tool this run cannot call, with the reason. */
export interface UnavailableTool {
  name: string;
  reason: UnavailableToolReason;
}

/** Decoder of `GET /integrations` for the platform side. */
export const sidecarIntegrationsReportSchema = z.object({
  integrations: z.array(
    z.object({
      integration_id: z.string(),
      namespace: z.string(),
      connection_label: z.string().optional(),
      state: z.enum(SIDECAR_INTEGRATION_STATES),
      error: z.string().optional(),
      tools: z
        .array(
          z.object({
            descriptor: z.looseObject({ name: z.string() }),
            fingerprint: toolFingerprintSchema,
          }),
        )
        .optional(),
      unavailable_tools: z
        .array(z.object({ name: z.string(), reason: z.enum(UNAVAILABLE_TOOL_REASONS) }))
        .optional(),
    }),
  ),
}) satisfies z.ZodType<SidecarIntegrationsReport>;

/**
 * Result of an integration boot pass: what spawned, what failed, and the
 * {@link IntegrationBootBreadcrumb}s of its phases.
 */
export interface IntegrationBootReport {
  /** False when any declared integration failed to boot. */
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
    /** Set on a local MCP server's operation, the one MCP exchange a sidecar journals. */
    mcp_method: z.literal("tools/call").optional(),
    /** The tool as its server names it; absent when the name is out of bounds. */
    tool_name: observedToolNameSchema.optional(),
    /** Whether the tool failed (`isError`, a JSON-RPC error); absent when the server gave no answer. */
    tool_error: z.boolean().optional(),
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
  )
  .refine(
    (call) =>
      call.mcp_method === "tools/call" ||
      (call.tool_name === undefined && call.tool_error === undefined),
    {
      message: "`tool_name` and `tool_error` describe a tool call: only with its `mcp_method`.",
      path: ["mcp_method"],
    },
  );
export type IntegrationCallRecord = z.infer<typeof integrationCallRecordSchema>;

/** Body of `POST /internal/integration-calls`. */
export const integrationCallsBodySchema = z.strictObject({
  calls: z.array(integrationCallRecordSchema).min(1).max(INTEGRATION_CALLS_MAX_PER_BATCH),
});
