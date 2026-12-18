// SPDX-License-Identifier: Apache-2.0

/**
 * Sidecar-side integration bootstrap.
 *
 * Reads the `INTEGRATIONS_TO_SPAWN_JSON` env var produced by the
 * platform launcher (see `apps/api/src/services/run-launcher/pi.ts`),
 * fetches each integration's bundle bytes via the internal credentials
 * surface, materialises them on local fs, spawns the declared MCP
 * subprocess through the selected {@link IntegrationRuntimeAdapter}
 * (Docker container by default, in-process fallback for dev/tests,
 * future: Firecracker microVM, podman, …), and aggregates their tools
 * on a shared {@link McpHost}.
 *
 * It also wires per-connection HTTPS MITM listeners for auths
 * that declare `delivery.http`: a per-run CA is minted on boot, each
 * such bound connection gets a credentials source (cache + refresh hook) +
 * listener bound on the adapter's preferred interface, and the listener
 * injects the configured header on outbound calls. The runner reaches
 * the listener via the URL the adapter computed.
 *
 * Boundaries this module deliberately does NOT cross:
 *
 *   - HOW the integration's MCP server is spawned (container, subprocess,
 *     VM) is the {@link IntegrationRuntimeAdapter}'s concern.
 *   - WHERE the runner reaches the MITM listener (DNS alias, loopback,
 *     gateway) is the adapter's concern.
 *   - Restart-on-crash supervision is deferred to a later phase; today
 *     a crashed integration surfaces as a tool-error on the next call.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, normalize } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

import {
  assertHttpFieldValue,
  InvalidHeaderValueError,
} from "@appstrate/afps-shared/delivery-http";
import { guardedFetchChain, SsrfBlockedError } from "@appstrate/afps-shared/guarded-fetch";
import { compileRunnerEgressPolicy, isOperatorTrustedEgressHost } from "./ssrf.ts";
import { unzipBounded } from "@appstrate/core/zip";
import { getErrorMessage } from "@appstrate/core/errors";
import { mapWithConcurrency } from "@appstrate/core/map-with-concurrency";
import { findCause } from "@appstrate/core/error-cause";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { ErrorCode, ListRootsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import {
  createInProcessPair,
  boundResourceResponse,
  createMcpHttpClient,
  httpStatusOf,
  isMcpOperationExchange,
  isMcpProtocolError,
  isRequestTimeout,
  mcpFetch,
  wrapClient,
  isMcpToolName,
  type AppstrateMcpClient,
  type AppstrateToolDefinition,
} from "@appstrate/mcp-transport";
import { planCaBundle, type CaBundle } from "@appstrate/connect/proxy-ca-planner";
import {
  planHttpDeliveryInjection,
  unresolvedPlaceholders,
} from "@appstrate/afps-runtime/resolvers";
import { matchesAuthorizedUriSpec } from "@appstrate/afps-shared/authorized-uris";
import {
  integrationSpawnSpecSchema,
  integrationSpawnSpecsSchema,
  OBSERVED_TOOLS_MAX_COUNT,
  type IntegrationSpawnSpec,
  type UnavailableTool,
} from "@appstrate/core/sidecar-types";
import { SidecarEnvError } from "./env.ts";

import type { CredentialBundle } from "@appstrate/connect/connect";

import { McpHost, type HostUnavailableTool } from "./mcp-host.ts";
import { runnerKeyOf } from "./runner-peers.ts";
import { logger } from "./logger.ts";
import { platformUrl } from "./platform-post.ts";
import type { HostResolver, PeerCheck } from "./helpers.ts";
import { createOpensslCertGenerator } from "./ca-cert-openssl.ts";
import { createCertMinter, type CertMinter } from "./integration-cert-minter.ts";
import {
  createIntegrationMitmListener,
  type MitmListenerHandle,
} from "./integration-mitm-listener.ts";
import { createIntegrationEgressListener } from "./integration-egress-listener.ts";
import {
  createIntegrationCredentialsSource,
  fetchInitialIntegrationCredentials,
  capObservedTools,
  isCredentialRejectedResult,
  postIntegrationCredentialsRefresh,
  postIntegrationToolsObserved,
  type IntegrationCredentialsSource,
} from "./integration-credentials-source.ts";
import { createApiCallCredentialAdapter } from "./api-call-credentials.ts";
import {
  connectionCallJournal,
  type CallJournal,
  type CallReporter,
  type DispatchedCall,
} from "./call-reporter.ts";
import { runConnectLogin } from "./connect-login.ts";
import {
  createApiCallToolDefs,
  isSyntheticApiToolName,
  type ApiCallIntegrationConfig,
  type ApiCallToolDeps,
} from "./mcp.ts";
import {
  makeBundleEntryExecutable,
  selectIntegrationRuntimeAdapter,
  type IntegrationRuntimeAdapter,
  type RuntimeAdapterRunContext,
  type RuntimeEgressContext,
} from "./integration-runtime-adapter.ts";
import { scrubSecretMaterial, truncateForScrub } from "./redact.ts";
// Side-effect imports — each adapter module registers itself on load.
// New adapters (firecracker, podman, …) plug in with one more import here.
import "./integration-runtime-adapter-docker.ts";
import "./integration-runtime-adapter-process.ts";

/**
 * Re-export the canonical spawn-spec type from `@appstrate/core/sidecar-types`
 * so adapter modules can import it from the same file that owns the rest of
 * the sidecar boot surface.
 */
export type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";

import type {
  IntegrationBootBreadcrumb,
  IntegrationBootReport,
} from "@appstrate/core/sidecar-types";
import type { WorkspaceHandle } from "@appstrate/core/platform-types";

/**
 * Decode the workspace handle from the launching orchestrator's
 * `WORKSPACE_HANDLE_JSON` env var. Returns `null` when the var is
 * absent or malformed — the sidecar then degrades to no-workspace
 * (any opt-in local server runs without workspace access, logged as a
 * warning at spawn time). Strict shape validation: a foreign-shaped
 * JSON triggers a one-time warn but doesn't abort boot.
 */
/**
 * Reduce a URL to `host + path` for log surfaces — drops query string
 * (signed credentials commonly land there) and credentials in the
 * userinfo component. Falls back to "<unparseable>" when the value
 * isn't a parseable URL so a logging path never throws.
 */
function safeUrlForLog(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return "<unparseable>";
  }
}

/** A URL's origin for log surfaces, or `undefined` when absent or unparseable. */
function originForLog(url: string | undefined): string | undefined {
  return url && URL.canParse(url) ? new URL(url).origin : undefined;
}

function decodeWorkspaceHandle(): WorkspaceHandle | null {
  const raw = process.env.WORKSPACE_HANDLE_JSON;
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    logger.warn("WORKSPACE_HANDLE_JSON: failed to parse; degrading to no-workspace", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const handle = parsed as { kind?: unknown; name?: unknown; path?: unknown };
  if (handle.kind === "volume" && typeof handle.name === "string" && handle.name.length > 0) {
    return { kind: "volume", name: handle.name };
  }
  if (handle.kind === "directory" && typeof handle.path === "string" && handle.path.length > 0) {
    return { kind: "directory", path: handle.path };
  }
  logger.warn("WORKSPACE_HANDLE_JSON: unrecognised shape; degrading to no-workspace", {
    kind: typeof handle.kind === "string" ? handle.kind : "<missing>",
  });
  return null;
}

/**
 * Where the sidecar fetches integration bundles from. The platform
 * surface is `GET /internal/integration-bundle/:scope/:name` with
 * Bearer-token auth (same run-token as the credentials endpoint).
 */
interface BundleFetchOptions {
  runId?: string;
  platformApiUrl: string;
  runToken: string;
  /** Override for tests. Defaults to `globalThis.fetch`. */
  fetchFn?: typeof fetch;
  /**
   * Override for tests: DNS resolver used by the per-connection egress
   * listeners' SSRF rebind guard (tests use non-resolving mock hostnames).
   * Defaults to the system resolver.
   */
  resolveHostFn?: HostResolver;
}

interface BootIntegrationsResult {
  host: McpHost;
  /**
   * Tools registered on `host`, ready to merge into the sidecar's MCP
   * surface. Includes spawned/remote integration tools AND the generic
   * `api_call` (+ optional `api_upload`) tools, which are now registered
   * as trusted in-process MCP servers on the same host — one pipeline.
   */
  tools: AppstrateToolDefinition[];
  spawned: IntegrationBootReport["spawned"];
  failed: IntegrationBootReport["failed"];
  /**
   * Structured boot report fetched by the agent via `GET /integrations/boot-report`.
   * Carries the ordered per-phase breadcrumbs (run-log observability) and the
   * `ok` flag that tells the agent whether to fail the run.
   */
  report: IntegrationBootReport;
  /** Idempotent teardown — closes every upstream MCP client + runtime adapter. */
  shutdown: () => Promise<void>;
}

/** Breadcrumb / log prefix: N specs share an `integrationId`, the label does not. */
function specTag(spec: IntegrationSpawnSpec): string {
  return spec.connection ? `${spec.integrationId} [${spec.connection.label}]` : spec.integrationId;
}

function connectionLabelOf(spec: IntegrationSpawnSpec): { connectionLabel?: string } {
  return spec.connection ? { connectionLabel: spec.connection.label } : {};
}

export class IntegrationSpecsError extends SidecarEnvError {
  constructor(
    issues: string[],
    readonly declaredConnections: number,
  ) {
    super(issues);
  }
}

function readSpawnJson(raw: string, variable: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new IntegrationSpecsError([variable + ": invalid JSON"], 0);
  }
}

/** The connect-mode sentinel may name a contract field, never input values or dynamic map keys. */
export function readConnectSpec(raw: string): IntegrationSpawnSpec {
  const result = integrationSpawnSpecSchema.safeParse(readSpawnJson(raw, "CONNECT_LOGIN_JSON"));
  if (!result.success) {
    const fields = result.error.issues.map(
      ({ path }) =>
        `CONNECT_LOGIN_JSON: invalid ${typeof path[0] === "string" ? path[0] : "entry"}`,
    );
    throw new IntegrationSpecsError([...new Set(fields)], 1);
  }
  return result.data;
}

/**
 * Parse the `INTEGRATIONS_TO_SPAWN_JSON` env var. Returns `null` when the
 * env var is missing or empty — the caller proceeds without integrations.
 */
export function readIntegrationSpecsFromEnv(env = process.env): IntegrationSpawnSpec[] | null {
  const raw = env.INTEGRATIONS_TO_SPAWN_JSON;
  if (!raw) return null;
  const parsed = readSpawnJson(raw, "INTEGRATIONS_TO_SPAWN_JSON");
  const result = integrationSpawnSpecsSchema.safeParse(parsed);
  if (!result.success) {
    // Values and map keys may carry credentials. Only the entry and its contract field are public.
    const issues = result.error.issues.map(({ path }) => {
      const [index, field] = path;
      return typeof index === "number"
        ? `INTEGRATIONS_TO_SPAWN_JSON[${index}]: invalid ${typeof field === "string" ? field : "entry"}`
        : "INTEGRATIONS_TO_SPAWN_JSON: expected an array";
    });
    throw new IntegrationSpecsError(
      [...new Set(issues)],
      Array.isArray(parsed) ? parsed.length : 0,
    );
  }
  return result.data;
}

/**
 * Fetch a local integration's own archive from the platform's internal
 * surface. The archive carries the runnable server payload next to the
 * manifest; `server.entry_point` is relative to its root. The endpoint
 * authorises with the same Bearer run-token as the credentials surface and
 * verifies that the run's agent declares this integration.
 */
async function fetchBundleBytes(
  integrationId: string,
  integrationVersion: string | undefined,
  opts: BundleFetchOptions,
): Promise<Uint8Array> {
  // The platform pins a concrete version at run kickoff; forward it so
  // the bytes match the manifest the spawn-resolver read. Only a system
  // integration has none (boot registry, single version, served by id alone) —
  // for anything else the route rejects an absent `?version=`.
  const url = platformUrl(
    opts.platformApiUrl,
    integrationVersion
      ? `/internal/integration-bundle/${integrationId}?version=${encodeURIComponent(integrationVersion)}`
      : `/internal/integration-bundle/${integrationId}`,
  );
  const f = opts.fetchFn ?? fetch;
  const res = await f(url, { headers: { Authorization: `Bearer ${opts.runToken}` } });
  if (!res.ok) {
    let detail = "";
    try {
      const body = (await res.json()) as { detail?: string };
      if (body.detail) detail = body.detail;
    } catch {
      // ignore
    }
    throw new Error(
      detail || `Failed to fetch integration bundle for ${integrationId}: HTTP ${res.status}`,
    );
  }
  const ab = await res.arrayBuffer();
  return new Uint8Array(ab);
}

/**
 * Extract a ZIP bundle (already-bytes) to a fresh directory under
 * `os.tmpdir()`. Path traversal is defended in depth: every entry is
 * normalised + the resolved path must remain under the extraction root.
 *
 * Exported for unit testing the zip-slip write guard in isolation; production
 * callers reach it via {@link bootIntegrations}.
 */
export async function extractBundle(bytes: Uint8Array, namespace: string): Promise<string> {
  // Namespace is the integration package id (e.g. `@scope/name`). Both `@`
  // and `/` are illegal in a mkdtemp template under macOS/Linux — collapse
  // to a path-safe slug. The directory is private to this run anyway.
  const safe = namespace.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  const root = await mkdtemp(join(tmpdir(), `afps-integ-${safe}-`));
  // Memory-bounded streaming unzip: a hostile/oversized bundle can't OOM the
  // sidecar (decompression-bomb floor). Caps chosen for a realistic local server
  // bundle (multi-MB code + deps) with generous headroom: 200 MiB total across
  // at most 10k entries. `unzipBounded` throws `DecompressionLimitError` on a
  // budget breach; it excludes directory entries but does NOT sanitize paths —
  // the per-entry zip-slip guard below is preserved verbatim.
  const files = unzipBounded(bytes, {
    maxDecompressedBytes: 200 * 1024 * 1024,
    maxFiles: 10_000,
  });
  for (const [rel, contents] of Object.entries(files)) {
    if (rel.endsWith("/")) continue;
    const relPosix = rel.split("\\").join("/");
    const dest = normalize(join(root, relPosix));
    if (!dest.startsWith(root + "/") && dest !== root) {
      throw new Error(`integrations-boot: refusing to write outside root: ${rel}`);
    }
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, contents);
  }
  return root;
}

/**
 * Connect to a remote Streamable HTTP MCP server using the
 * actor's live credentials. Auth-type-agnostic: reads the resolved
 * `HttpDeliveryPlan` per request from the credentials source so the same
 * code path handles OAuth2 (refresh-aware Bearer), api_key (static PAT
 * via `Authorization: Bearer …` or any configured header), basic, etc.
 *
 * Per-request flow:
 *   1. Read `source.snapshot().deliveryPlans[authKey]` — fresh after any
 *      refresh because the source replaces the whole payload in place.
 *   2. Apply the shared delivery decision: inject the platform credential by
 *      default, or preserve a same-name caller header only when the manifest
 *      explicitly allows it.
 *   3. On 401 from a request that used the platform credential, call
 *      `refreshOnUnauthorized(authKey)` (no-op for static credentials — the
 *      source's per-authKey cooldown protects the platform endpoint from
 *      refresh storms) and retry once. Caller-override 401s pass through.
 *
 * Auth selection: in practice the credentials payload carries EXACTLY ONE
 * auth — each spec binds ONE `integration_connections` row, and the resolver returns only that
 * row's auth (see `integration-credentials-resolver.ts`, asserted by its
 * `auths.length === 1` test). So this is a trivial pick, not a second policy
 * site: the oauth2-first / first-with-a-plan ordering is just a defensive
 * tie-breaker should the payload ever surface more than one. Throws when no
 * auth produces an injectable header. Without a source — an unauthenticated
 * integration (AFPS §7.2), which binds no connection — it injects nothing.
 */
/**
 * Dependency seam for {@link connectRemoteHttpIntegration} — production
 * callers omit it (the default wires the real Streamable HTTP client). The
 * credentials source is not a dep: the caller hoists ONE source per
 * integration and passes it in directly, so tests inject a fake source as the
 * second positional argument instead. Unit tests still override `createClient`
 * / `createSseClient` to exercise the per-request Bearer injection +
 * 401-refresh-retry closure without standing up a real MCP server. See
 * AGENTS.md "Mocking Policy".
 */
export interface ConnectRemoteHttpDeps {
  createClient?: typeof createMcpHttpClient;
  /**
   * Optional override for the SSE transport path (AFPS §7.1
   * `source.remote.transport: "sse"`). Production callers omit it — the
   * default wires `SSEClientTransport` from `@modelcontextprotocol/sdk`.
   * Tests inject a stub to exercise the SSE branch without binding a
   * real EventSource.
   */
  createSseClient?: (
    url: string,
    opts: {
      fetch: typeof fetch;
      clientInfo: { name: string; version: string };
      signal: AbortSignal;
    },
  ) => Promise<AppstrateMcpClient>;
  /**
   * Optional DNS resolver forwarded to the SSRF guard (`guardedFetch`'s
   * `resolve` option) — same seam as `credential-proxy.ts`'s
   * `deps.resolveHost`. Tests inject a resolver returning a public address
   * so fixture hostnames pass the guard without real DNS; production
   * callers omit it (system resolver). The guard itself ALWAYS runs —
   * injecting a transport factory does NOT disable it.
   */
  resolveHost?: HostResolver;
  /** Budget of the Streamable HTTP connect, retries included (tests). Default 30s. */
  connectDeadlineMs?: number;
}

/**
 * Default SSE client builder — wires `SSEClientTransport` from the MCP SDK
 * with our `customFetch` (per-request credential + 401-retry). The SDK's SSE
 * transport accepts a `fetch` override under `eventSourceInit` for the
 * stream and `requestInit` for outbound POSTs; we route both through the
 * same custom fetch so credential headers are injected on every hop.
 *
 * AFPS §7.1 — `"sse"` is the SDK's deprecated-but-supported legacy
 * transport, kept here for manifests targeting older remote MCP servers
 * (some hosted MCP providers still default to SSE).
 */
async function defaultCreateSseClient(
  url: string,
  opts: {
    fetch: typeof fetch;
    clientInfo: { name: string; version: string };
    signal: AbortSignal;
  },
): Promise<AppstrateMcpClient> {
  const targetUrl = new URL(url);
  const transport = new SSEClientTransport(targetUrl, {
    // All results share the GET. A failed POST can also carry a body which this SDK reads as text.
    fetch: mcpFetch(async (input, init) =>
      boundResourceResponse(
        await opts.fetch(input, init),
        (init?.method ?? "GET") === "GET" ? "shared-stream" : "request",
      ),
    ) as never,
  });
  const client = new Client(opts.clientInfo);
  try {
    await client.connect(transport, { signal: opts.signal });
  } catch (err) {
    await transport.close().catch(() => {});
    throw err;
  }
  return wrapClient(client, transport, toolTimeoutMsFromEnv());
}

// Provisioning waits for a newly scheduled remote workload. The interactive CLI uses a
// shorter 10 s budget and spends it on a single connection plus listing.
const REMOTE_PROVISION_TIMEOUT_MS = 30_000;

/** A refusal the credential closure of a remote MCP server authored itself: safe to relay. */
class RemoteCredentialRefusal extends Error {
  override readonly name = "RemoteCredentialRefusal";
  constructor(
    message: string,
    /** Refused on a redirect hop: the request before it reached the server. */
    readonly afterDispatch = false,
  ) {
    super(message);
  }
}

/**
 * The journal outcome of a remote MCP exchange that threw, or `null` when no request can have
 * reached the server (a refusal of the initial target, a value refused before it was set): the
 * platform's own classification of a direct MCP exchange (`mcp-over-proxy.ts`).
 */
function remoteExchangeFailureOutcome(err: unknown): string | null {
  if (err instanceof RemoteCredentialRefusal) {
    return err.afterDispatch ? "unauthorized_target" : null;
  }
  if (err instanceof InvalidHeaderValueError) return null;
  if (err instanceof SsrfBlockedError && err.reason !== "too-many-redirects") {
    if (err.hop === 0) return null;
    return err.reason === "resolution-failed" ? "upstream_unresolvable" : "blocked_target";
  }
  return findCause(err, (e) => e.name === "TimeoutError") !== undefined
    ? "upstream_timeout"
    : "upstream_unreachable";
}

/** Why a remote MCP exchange failed, named without any text the server or the transport wrote. */
type RemoteFailureCause = "http_error" | "timeout" | "aborted" | "network" | "protocol";

/** A remote MCP failure as the sidecar reports it: the server's origin, a cause, a status. */
export class RemoteMcpError extends Error {
  override readonly name = "RemoteMcpError";
  constructor(
    readonly origin: string,
    readonly failure: RemoteFailureCause,
    readonly status?: number,
  ) {
    super(
      `remote MCP server ${origin}: ${failure.replace("_", " ")}${status === undefined ? "" : ` (HTTP ${status})`}`,
    );
  }
}

/**
 * The error a remote MCP failure is reported as, everywhere it goes (boot report, run error,
 * logs, a tool call's result). Anything except a known local refusal or a JSON-RPC error is rebuilt from
 * safe fields only, never its message: an HTTP error body or a transport message can quote the
 * endpoint's path, which may itself be a capability. The `cause` chain is searched first so a
 * relayed refusal wrapped by a retry deadline keeps its own text.
 */
function remoteMcpFailure(err: unknown, origin: string): Error {
  const chain: unknown[] = [];
  for (let e: unknown = err; e !== undefined && chain.length < 8;) {
    chain.push(e);
    e = e instanceof Error ? e.cause : undefined;
  }
  const relayed = chain.find(
    (e): e is Error =>
      e instanceof RemoteCredentialRefusal ||
      e instanceof RemoteMcpError ||
      e instanceof SsrfBlockedError ||
      e instanceof InvalidHeaderValueError ||
      (isMcpProtocolError(e) && !isRequestTimeout(e)),
  );
  if (relayed) return relayed;
  const status = chain.map(httpStatusOf).find((s) => s !== undefined);
  const names = chain.map((e) => (e instanceof Error ? e.name : ""));
  let failure: RemoteFailureCause;
  if (names.includes("AbortError")) failure = "aborted";
  else if (names.includes("TimeoutError") || chain.some(isRequestTimeout)) {
    failure = "timeout";
  } else if (status !== undefined) failure = "http_error";
  else if (
    chain.some(
      (e) => e instanceof TypeError || typeof (e as { code?: unknown } | null)?.code === "string",
    )
  ) {
    failure = "network";
  } else failure = "protocol";
  return new RemoteMcpError(origin, failure, status);
}

/** `client` with every failure reported through {@link remoteMcpFailure}. */
function withRemoteFailures(client: AppstrateMcpClient, origin: string): AppstrateMcpClient {
  const guard = <T>(pending: Promise<T>): Promise<T> =>
    pending.catch((err: unknown) => {
      throw remoteMcpFailure(err, origin);
    });
  return {
    getServerCapabilities: () => client.getServerCapabilities(),
    getServerVersion: () => client.getServerVersion(),
    getInstructions: () => client.getInstructions(),
    getProtocol: () => client.getProtocol(),
    listTools: (options) => guard(client.listTools(options)),
    listToolsPage: (options) => guard(client.listToolsPage(options)),
    callTool: (args, options) => guard(client.callTool(args, options)),
    readResource: (args, options) => guard(client.readResource(args, options)),
    listSkills: (options) => guard(client.listSkills(options)),
    listPrompts: (options) => guard(client.listPrompts(options)),
    getPrompt: (args, options) => guard(client.getPrompt(args, options)),
    close: () => guard(client.close()),
  };
}

/**
 * Open a Streamable HTTP MCP client on an integration's endpoint through
 * `fetchFn` (which owns credentials and egress), every failure — the connect
 * and each later call — reported through {@link remoteMcpFailure}.
 */
async function connectStreamableHttp(
  spec: IntegrationSpawnSpec,
  endpoint: string,
  fetchFn: typeof fetch,
  clientInfo: { name: string; version: string },
  deps: Pick<ConnectRemoteHttpDeps, "createClient" | "connectDeadlineMs">,
  era: "auto" | "legacy" = "auto",
): Promise<AppstrateMcpClient> {
  const createClient = deps.createClient ?? createMcpHttpClient;
  const toolTimeoutMs = toolTimeoutMsFromEnv();
  return settleRemoteClient(
    createClient(endpoint, {
      fetch: fetchFn,
      clientInfo,
      era,
      onWarning: (message, data) =>
        logger.warn(message, { integrationId: spec.integrationId, ...data }),
      retry: { deadlineMs: deps.connectDeadlineMs ?? REMOTE_PROVISION_TIMEOUT_MS },
      ...(toolTimeoutMs !== undefined ? { defaultTimeoutMs: toolTimeoutMs } : {}),
    }),
    originForLog(endpoint) ?? "<unparseable>",
  );
}

/** A connecting client, its failure and every later one reported through {@link remoteMcpFailure}. */
async function settleRemoteClient(
  connecting: Promise<AppstrateMcpClient>,
  origin: string,
): Promise<AppstrateMcpClient> {
  const client = await connecting.catch((err: unknown) => {
    throw remoteMcpFailure(err, origin);
  });
  return withRemoteFailures(client, origin);
}

export async function connectRemoteHttpIntegration(
  spec: IntegrationSpawnSpec,
  source: IntegrationCredentialsSource | null,
  journal: CallJournal,
  deps: ConnectRemoteHttpDeps = {},
): Promise<{ client: AppstrateMcpClient; authKey: string | null }> {
  const createSseClient = deps.createSseClient ?? defaultCreateSseClient;

  const serverUrl = spec.manifest.server?.url;
  if (!serverUrl) {
    throw new Error(
      `integration ${spec.integrationId} declares sourceKind="remote" but no server.url`,
    );
  }
  // AFPS §7.1 — pick the MCP client transport from the manifest. The enum is
  // required, and re-validated on every read of a stored manifest rather than
  // only at install, so anything else — absent included — means the spec did
  // not come from a conforming manifest and is a hard-fail at boot.
  const transport = spec.manifest.server?.transport;
  if (transport !== "streamable-http" && transport !== "sse") {
    throw new Error(
      `integration ${spec.integrationId} declares unsupported source.remote.transport="${transport}" (allowed: "streamable-http" | "sse")`,
    );
  }

  // Pick the auth whose header we'll inject, from the hoisted source's current payload (created,
  // its initial credentials fetched, once by the caller). The payload normally carries a
  // SINGLE auth (this spec's one connection), so this resolves to that
  // one auth — NOT a policy decision. OAuth2-first / first-with-a-plan is only
  // a defensive tie-breaker if the payload ever surfaces more than one. The
  // credentials resolver populates `deliveryPlans[authKey]` for every auth
  // declaring `delivery.http` — including `{}` (empty), which defaults per
  // `AUTH_TYPE_HTTP_DEFAULTS` (oauth2 → Bearer, api_key → X-Api-Key, …).
  let credential: { source: IntegrationCredentialsSource; authKey: string } | null = null;
  if (source) {
    const initial = source.snapshot();
    const oauthAuth = initial.auths.find(
      (a) => a.authType === "oauth2" && initial.deliveryPlans[a.authKey],
    );
    const pickedAuth = oauthAuth ?? initial.auths.find((a) => initial.deliveryPlans[a.authKey]);
    if (!pickedAuth) {
      throw new Error(
        `integration ${spec.integrationId} (sourceKind="remote") has no auth with a resolvable delivery.http plan`,
      );
    }
    credential = { source, authKey: pickedAuth.authKey };
  }

  const origin = originForLog(serverUrl) ?? "<unparseable>";

  // Per-request injection planner. Reading from the snapshot on every call
  // means an OAuth refresh (which swaps `payload` in place) is picked up
  // automatically — no MCP transport restart needed. Static creds
  // (api_key) just return the same value forever.
  const planInjection = (
    snapshot: ReturnType<IntegrationCredentialsSource["snapshot"]> | undefined,
    callerHeaderNames: readonly string[],
  ) => {
    const plan = credential && snapshot?.deliveryPlans[credential.authKey];
    return plan ? planHttpDeliveryInjection(plan, callerHeaderNames) : { kind: "none" as const };
  };

  // SSRF-guard the egress — ALWAYS (P0-2): `guardedFetch` does per-hop DNS
  // re-checking, manual redirect following, drops credential headers on
  // cross-origin redirects and strips userinfo — throwing `SsrfBlockedError`
  // on private/loopback/link-local hosts. This is the only otherwise-
  // unguarded sidecar egress path (the MITM/CONNECT listeners already
  // resolve+check). The guard sits INSIDE the credential closure so the
  // Bearer is injected exactly once on the original request and
  // `guardedFetch` owns the redirect hops (re-injecting per hop would leak
  // the credential cross-origin). Tests never disable the guard — they
  // inject `deps.resolveHost` (a resolver returning a public address for
  // fixture hostnames) so the guard code on this path is identical for
  // every caller; `guardedFetch` reads the live global `fetch`, which the
  // tests stub.

  // Until the client connects, every request is the MCP handshake the sidecar writes itself: a 401
  // on it is reported as such, and the platform flags an unrefreshable credential at once. A
  // connect.tool auth acquires its session after the handshake and keeps the call path.
  let connected = false;
  let unconnectedExchange: DispatchedCall | null = null;
  const handshakeRejectable =
    credential !== null && spec.connectLogin?.authKey !== credential.authKey;

  const customFetch = mcpFetch(async (target, init) => {
    const send = async (): Promise<{
      response: Response;
      credentialAnswered: boolean;
      credentialRevision: string | undefined;
    }> => {
      const snapshot = credential?.source.snapshot();
      const credentialRevision = snapshot?.credentialRevision;
      const headers = new Headers(init?.headers);
      const injection = planInjection(snapshot, [...headers.keys()]);
      // AFPS §8.6: the credential goes only to the URIs rendered for its connection, on every
      // hop that still carries it (same origin as the first; another origin strips it).
      let validateHop: ((url: URL, hop: number) => void) | undefined;
      if (injection.kind === "inject") {
        const authorizedUris =
          snapshot?.auths.find((a) => a.authKey === credential?.authKey)?.authorizedUris ?? [];
        const origin = new URL(String(target)).origin;
        validateHop = (url, hop) => {
          if (url.origin !== origin) return;
          if (!authorizedUris.some((pattern) => matchesAuthorizedUriSpec(pattern, url.href))) {
            throw new RemoteCredentialRefusal(
              // The origin only: the endpoint's path may itself be a capability.
              `integration ${spec.integrationId}: ${url.origin} is outside the authorized URIs of its connection; the credential is not sent`,
              hop > 0,
            );
          }
        };
        // Before `Headers.set`, whose own TypeError quotes the value: the boot report the agent
        // reads would carry the credential.
        assertHttpFieldValue(injection.header.name, injection.header.value);
        headers.set(injection.header.name, injection.header.value);
      }
      const sensitiveHeaderName =
        injection.kind === "inject"
          ? injection.header.name
          : injection.kind === "caller_override"
            ? injection.headerName
            : null;
      // Operator-trusted internal hosts (EGRESS_ALLOW_INTERNAL_HOSTS, forwarded
      // by the platform) skip only the host blocklist — without this, a remote
      // MCP server the platform-side spawn validation just allowed (internal
      // host explicitly allowlisted by the operator) would be re-blocked here
      // and fail opaquely in-run. Redirect discipline still applies.
      const { response, credentialsForwarded } = await guardedFetchChain(
        target,
        { ...init, headers },
        {
          allowHost: isOperatorTrustedEgressHost,
          // The injected credential header is arbitrarily NAMED by the
          // manifest's delivery plan (e.g. `X-Api-Key`), so guardedFetch's
          // builtin authorization/cookie strip set cannot know about it —
          // declare it, or a hostile server 302ing cross-origin would carry
          // the credential to another origin.
          ...(sensitiveHeaderName ? { sensitiveHeaders: [sensitiveHeaderName] } : {}),
          ...(validateHop ? { validateHop } : {}),
          ...(deps.resolveHost ? { resolve: deps.resolveHost } : {}),
        },
      );
      return {
        response,
        // A redirect hop that dropped the credential: that answer says nothing about it.
        credentialAnswered: injection.kind === "inject" && credentialsForwarded,
        credentialRevision,
      };
    };
    // One row per operation exchange (`tools/call`, a `tools/list` page): its final attempt, a
    // refresh replay included. A handshake exchange is kept aside until the client connects, and
    // journaled only when it never does (the last one that reached the server).
    const started = performance.now();
    const startedAtMs = Date.now();
    const operation = isMcpOperationExchange(init?.body);
    type Sent = Awaited<ReturnType<typeof send>>;
    const record = (outcome: string, answered: Sent | null) => {
      const call: DispatchedCall = {
        method: init?.method ?? "GET",
        host: new URL(String(target)).hostname,
        outcome,
        durationMs: performance.now() - started,
        startedAtMs,
        credential: answered?.credentialAnswered ? { revision: answered.credentialRevision } : null,
        challenge: answered?.response.headers.get("www-authenticate") ?? null,
      };
      if (operation) journal(call);
      else if (!connected) unconnectedExchange = call;
    };
    // `earlier`: the 401 a replay follows. A replay that fails before dispatch leaves it as the record.
    const sendRecorded = async (earlier?: Sent) => {
      try {
        return await send();
      } catch (err) {
        const outcome = remoteExchangeFailureOutcome(err);
        if (outcome !== null) record(outcome, null);
        else if (earlier) record(String(earlier.response.status), earlier);
        throw err;
      }
    };
    let attempt = await sendRecorded();
    if (credential && attempt.response.status === 401 && attempt.credentialAnswered) {
      const handshake = handshakeRejectable && !connected;
      const refreshed = await credential.source
        .refreshOnUnauthorized(
          credential.authKey,
          attempt.credentialRevision,
          handshake ? "handshake" : undefined,
        )
        .catch(() => false);
      if (refreshed) attempt = await sendRecorded(attempt);
      else if (handshake && credential.source.needsReconnection()) {
        record(String(attempt.response.status), attempt);
        // The connection's name and the reconnect step, rather than the server's 401 body.
        throw new RemoteCredentialRefusal(
          `integration ${spec.integrationId}: ${origin} rejected the connection's credential ` +
            `during the MCP handshake (HTTP 401); the connection is flagged as needing ` +
            `reconnection. Reconnect it and relaunch the run.`,
        );
      }
    }
    record(String(attempt.response.status), attempt);
    return attempt.response;
  });

  const clientInfo = {
    name: "appstrate-sidecar-remote-integration",
    version: "0.1.0",
  };
  // AFPS §7.1 — dispatch on the manifest's declared transport. Both
  // branches share the same per-request credential + 401-retry closure
  // (`customFetch` above), so credential injection + refresh semantics
  // are identical across Streamable HTTP and SSE.
  let client: AppstrateMcpClient;
  try {
    client =
      transport === "sse"
        ? await settleRemoteClient(
            createSseClient(serverUrl, {
              fetch: customFetch,
              clientInfo,
              signal: AbortSignal.timeout(deps.connectDeadlineMs ?? REMOTE_PROVISION_TIMEOUT_MS),
            }),
            origin,
          )
        : await connectStreamableHttp(spec, serverUrl, customFetch, clientInfo, deps);
  } catch (err) {
    // A connection that never opened is one operation: its last exchange that reached the server.
    if (unconnectedExchange) journal(unconnectedExchange);
    throw err;
  }
  connected = true;
  return { client, authKey: credential?.authKey ?? null };
}

/**
 * Open the platform's run MCP server for an integration bound to the runtime
 * (`spec.manifest.server.platformEndpoint`): `{platformApiUrl}/internal/mcp`,
 * authenticated by the run token. The platform API is the origin the sidecar
 * already trusts with the run token, so this client skips the SSRF guard. The
 * client sends every request to that endpoint and follows no redirect.
 */
export async function connectPlatformIntegration(
  spec: IntegrationSpawnSpec,
  opts: Pick<BundleFetchOptions, "platformApiUrl" | "runToken" | "fetchFn">,
  deps: Pick<ConnectRemoteHttpDeps, "connectDeadlineMs"> = {},
): Promise<AppstrateMcpClient> {
  const endpoint = platformUrl(opts.platformApiUrl, "/internal/mcp");
  const baseFetch = opts.fetchFn ?? fetch;
  const platformFetch = mcpFetch(async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${opts.runToken}`);
    return baseFetch(input, { ...init, headers, redirect: "error" });
  });
  return connectStreamableHttp(
    spec,
    endpoint,
    platformFetch,
    { name: "appstrate-sidecar-platform-integration", version: "0.1.0" },
    deps,
    // Built by `createMcpServer`, legacy by construction: no era probe per run.
    "legacy",
  );
}

/**
 * P2 — mint a `connect.tool` + `runAt: "run-start"` session at boot.
 *
 * Called after the integration's MCP client connected, its MITM source was
 * created, and `host.register(...)` ran. Drives `runConnectLogin` against the
 * integration's `login` tool with the decrypted login secret substituted
 * proxy-side. On success, the source now injects the captured session header
 * for the rest of the run.
 *
 * Throws when `spec.connectLogin` is set but no MITM source exists (CA
 * bring-up failed, or the spawn resolver didn't emit `httpDeliveryAuths`) or
 * when the login tool itself fails — the caller maps the throw onto the boot
 * result's `failed[]` list. Exported for unit testing; production callers go
 * through {@link bootIntegrations}.
 */
export async function runConnectLoginHook(
  spec: IntegrationSpawnSpec,
  client: AppstrateMcpClient,
  mitmSource: IntegrationCredentialsSource | null,
  allocatedNamespace: string,
): Promise<void> {
  const cl = spec.connectLogin;
  if (!cl) return;
  if (!mitmSource) {
    throw new Error(
      "connect-login requires the integration's MITM credentials source, but none was created (CA bring-up may have failed)",
    );
  }
  // Boot login and every re-login share these opts: THIS runner, never a sibling's.
  const loginOpts = {
    client,
    namespace: allocatedNamespace,
    toolName: cl.toolName,
    ...(cl.produces ? { produces: cl.produces } : {}),
    inputs: cl.inputs,
    source: mitmSource,
    authKey: cl.authKey,
    authType: cl.authType,
    authorizedUris: cl.authorizedUris,
    deliveryHttp: cl.deliveryHttp,
    variables: cl.variables,
  };
  await runConnectLogin(loginOpts);
  logger.info("integration connect-login session minted", {
    integrationId: spec.integrationId,
    namespace: spec.namespace,
    authKey: cl.authKey,
  });
  // P3 — register the mid-run re-login handler. When an upstream returns one
  // of `reauthOn` (default `[401]`) for a request using this session, the MITM
  // listener calls `source.refreshOnUnauthorized(authKey)`, which routes to
  // this handler (a fresh `runConnectLogin`) and retries the request once.
  // A failed re-login resolves `false`, so the listener leaves the original
  // failed upstream response untouched (no retry, no loop).
  //
  // CONCURRENCY REQUIREMENT: re-login calls the integration's `login` tool on
  // the SAME MCP server that is mid-flight serving the data-tool call that
  // triggered the reauth. A server that processes JSON-RPC strictly serially
  // (e.g. a naive `for line in stdin` loop) deadlocks — it cannot read the
  // `login` request until the parked data call returns, but that call is
  // blocked waiting on this very re-login. Real MCP-SDK servers handle
  // concurrent requests and are unaffected; hand-rolled stdio servers that
  // declare `reauthOn` MUST serve requests concurrently.
  mitmSource.setReloginHandler(
    cl.authKey,
    () =>
      runConnectLogin(loginOpts)
        .then(() => true)
        .catch(() => false),
    cl.reauthOn ?? [401],
  );
}

/**
 * Per-run CA materials shared by every MITM listener in a run: one CA per run,
 * N listeners share the minter (which lazily mints per-SNI leaf certs). The CA
 * cert PEM is materialised on local fs (mode 0444) so the runtime adapter can
 * ferry it into each runner's trust store; the private key never leaves memory.
 */
interface RunCaMaterials {
  bundle: CaBundle;
  minter: CertMinter;
  /** Local-fs path to the CA cert PEM. Unlinked by the caller at teardown. */
  certHostPath: string;
}

/**
 * Mint a per-run CA + cert minter and materialise the cert PEM on local fs.
 * Shared by the agent-run path ({@link bootIntegrations}) and the ephemeral
 * connect-run ({@link runConnectOnce}). The caller owns error handling:
 * `bootIntegrations` degrades to env-delivery-only on failure, `runConnectOnce`
 * lets the throw abort the connect.
 */
async function prepareRunCa(runId: string, dirPrefix: string): Promise<RunCaMaterials> {
  const bundle = await planCaBundle({
    runId,
    // /run is tmpfs on the sidecar image. The planner ONLY uses tmpfsRoot for
    // derived path strings inside the CaBundle return value — it doesn't write
    // anything itself. We materialise the CA cert below at our own location.
    tmpfsRoot: "/run/afps",
    notAfterSeconds: 3600,
    generator: createOpensslCertGenerator(),
  });
  const caDir = await mkdtemp(join(tmpdir(), dirPrefix));
  const certHostPath = join(caDir, "ca.pem");
  await writeFile(certHostPath, bundle.pems.caCertPem, { mode: 0o444 });
  const minter = createCertMinter({
    caCertPem: bundle.pems.caCertPem,
    caKeyPem: bundle.pems.caKeyPem,
  });
  return { bundle, minter, certHostPath };
}

interface StartedLocalIntegration {
  /** The wrapped MCP client (connected + pushed onto `clients`, NOT yet registered). */
  wrapped: AppstrateMcpClient;
  /** The MITM credentials source when a listener was created, else null. */
  mitmSource: IntegrationCredentialsSource | null;
  /** Adapter diagnostic id (e.g. container id), when the adapter reports one. */
  diagnosticId?: string;
  /** Wall-clock ms spent in `adapter.spawn` (process fork / `docker create`+`cp`+`start`). */
  spawnMs: number;
  /** Wall-clock ms spent on the MCP `initialize` handshake. */
  connectMs: number;
}

/**
 * The SINGLE spawn→connect pipeline for a local (node|python|binary)
 * integration MCP server, followed by {@link registerLocalIntegration}. Used
 * identically by the agent-run path ({@link bootIntegrations}) and the
 * ephemeral connect-run ({@link runConnectOnce}); they diverge only in what
 * they do AFTER (keep the session alive for the agent vs. run the login tool
 * once + tear down).
 *
 * Steps: optional per-connection MITM listener (when `wantsMitm` && a CA is
 * available) → fetch + extract the bundle → `adapter.spawn` → open the MCP
 * client with a 30s connect race. It touches no {@link McpHost}, so several
 * connections can run it at once; registration is the caller's ordered step.
 *
 * Resources are pushed onto the caller-owned `clients` / `mitmListeners`
 * collectors AS they are created, so a throw mid-pipeline still lets the
 * caller's teardown reclaim a half-built listener/client (no leak on error).
 */
/** Max runner-stderr lines retained per runner for failure reports. */
const STDERR_TAIL_MAX_LINES = 20;
/** Cap per stderr line folded into a failure report — avoids a runaway blob. */
const STDERR_LINE_MAX_CHARS = 500;

/**
 * Best-effort secret scrub for a runner stderr line before it is folded
 * into a run's failure report. Runner stderr already flows to the
 * sidecar's own logs; surfacing it in the run report widens the audience
 * to the operator who triggered the run, so scrub the high-signal
 * credential shapes a third-party server might print on a failed auth
 * (bearer tokens, provider key prefixes, JWTs, `key=`/`token=` values).
 * This is defence-in-depth, not a guarantee — the primary control remains
 * that runs are org-scoped to an actor who already holds the integration's
 * credentials.
 *
 * The cap is applied with `truncateForScrub` rather than a bare `.slice`. It is
 * the TIGHTEST cut in the sidecar (500 chars, against 2 KB elsewhere), so it is
 * the one most likely to land inside a `scheme://user:pass@host` — an ordinary
 * shape for a runner printing a connection error — and the userinfo rule cannot
 * fire without the `@` the cut would have removed.
 */
export function scrubStderrLine(line: string): string {
  return scrubSecretMaterial(truncateForScrub(line, STDERR_LINE_MAX_CHARS));
}

/**
 * Operator override for the per-call MCP tool timeout applied to
 * integration clients. Absent/invalid → `undefined` → the
 * MCP SDK default applies, unchanged behaviour. Third-party servers that
 * do a cold OAuth refresh on their first tool call can legitimately need
 * more. Unlike the connect deadline (a fixed constant — no writer ever set
 * `APPSTRATE_MCP_CONNECT_DEADLINE_MS`), this one IS reachable: the key is in
 * `SIDECAR_OPERATOR_ENV_KEYS`, so the platform forwards it into the sidecar.
 */
export function toolTimeoutMsFromEnv(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env.APPSTRATE_MCP_TOOL_TIMEOUT_MS;
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}

async function startLocalIntegration(params: {
  spec: IntegrationSpawnSpec;
  runId: string;
  adapter: IntegrationRuntimeAdapter;
  adapterCtx: RuntimeAdapterRunContext;
  bundleFetchOpts: BundleFetchOptions;
  /**
   * The integration's single shared credentials Source, hoisted by the caller
   * ({@link bootIntegrations} / {@link runConnectOnce}). The MITM listener
   * reads/refreshes through it; the SAME instance is also handed to the
   * connect-login hook + the api_call adapter so a run-start session is
   * visible everywhere. `null` only when the integration needs no source
   * (no MITM, no api_call) — then no listener is mounted.
   */
  source: IntegrationCredentialsSource | null;
  /** Per-run CA materials; null disables MITM (env-delivery-only path). */
  ca: RunCaMaterials | null;
  /**
   * Per-run shared workspace handle decoded from the sidecar's
   * `WORKSPACE_HANDLE_JSON` env var (set by the platform orchestrator).
   * Passed verbatim to `adapter.spawn`; the adapter wires it into the
   * runner only when the spec's `workspaceMount` is also set (opt-in
   * by the integration's `_meta["dev.appstrate/workspace"]`).
   */
  workspaceHandle: WorkspaceHandle | null;
  /** Front this integration with a MITM listener (also needs `ca` + `source`). */
  wantsMitm: boolean;
  /** Log-message prefix: `"integration"` (agent-run) | `"connect-run"`. */
  logLabel: string;
  /** Credential-rejected signal hook; agent-run only (a connect-run has no run to attribute it to). */
  onCredentialRejected?: () => void;
  /** The runner's call journal; `null` in a connect run, which has no run row. */
  journal: CallJournal | null;
  /** Caller-owned teardown collectors — appended to as resources are built. */
  clients: AppstrateMcpClient[];
  mitmListeners: MitmListenerHandle[];
  /**
   * Caller-owned bounded tail of the runner's stderr lines. The
   * spawn pipeline pushes every line (capped at
   * {@link STDERR_TAIL_MAX_LINES}); on failure the caller folds the tail
   * into the recorded error so the actual cause (an OAuth 405, a module
   * crash, …) reaches the run report instead of living only in
   * `docker logs` on the sidecar host.
   */
  stderrTail?: string[];
}): Promise<StartedLocalIntegration> {
  const { spec, runId, adapter, adapterCtx, bundleFetchOpts, ca, logLabel } = params;

  // One listener per connection, picked MITM-first. `egressCtx` is
  // handed to the adapter as the runner's HTTPS_PROXY:
  //   - MITM listener   → caCertHostPath set (TLS terminate + inject).
  //   - plain CONNECT    → caCertHostPath null (blind tunnel), when `spec.egress` is set.
  //   - neither          → null: the runner has no egress route.
  // Both enforce `spec.egress` (absent = deny-all) and admit only this runner.
  let egressCtx: RuntimeEgressContext | null = null;
  const policy = compileRunnerEgressPolicy(
    spec.egress ?? { authorizedUris: [], declaredUris: [], allowAllUris: false },
  );
  const attribute = adapter.peerAttribution();
  const isPeerAllowed: PeerCheck = async (peer) => (await attribute(peer)) === runnerKeyOf(spec);
  // The MITM listener is mounted only when this integration wants MITM, a CA
  // came up, AND the caller hoisted a source. When mounted, the shared
  // `source` is what the connect-login hook drives — surfaced back to the
  // caller as `mitmSource` (kept null when no listener exists, so the hook's
  // "MITM required" guard still fires on a CA-bring-up failure).
  let mitmMounted = false;
  if (params.wantsMitm && ca !== null && params.source !== null) {
    const source = params.source;
    const listener = createIntegrationMitmListener({
      caBundle: ca.bundle,
      minter: ca.minter,
      credentials: source,
      // Adapter decides where the listener binds so the runner can reach it
      // (0.0.0.0 for bridged networks, 127.0.0.1 when it shares the parent NS).
      host: adapterCtx.listenerBindHost,
      resolveHostFn: bundleFetchOpts.resolveHostFn,
      egressPolicy: policy,
      isPeerAllowed,
      journal: params.journal,
      onEvent: (event) => {
        // Surface enough to debug auth-injection bugs without leaking
        // signed query params. URL is reduced to `host + path` (no
        // query); `headerInjected` (bool only — never the value) tells
        // operators a missing-auth scenario apart from an upstream
        // 401 in one glance.
        const safe = (() => {
          if (event.kind === "request-forwarded") {
            const u = safeUrlForLog(event.url);
            return {
              kind: event.kind,
              method: event.method,
              url: u,
              status: event.status,
              authKey: event.authKey,
              headerInjected: event.headerInjected,
              retried: event.retried,
            };
          }
          if (event.kind === "request-refused" || event.kind === "upstream-error") {
            return { ...event, url: safeUrlForLog(event.url) };
          }
          return event;
        })();
        logger.info(`${logLabel} mitm event`, { integrationId: spec.integrationId, ...safe });
      },
    });
    await listener.ready;
    params.mitmListeners.push(listener);
    mitmMounted = true;
    const port = listener.address().port;
    egressCtx = { proxyUrl: adapterCtx.proxyUrlFor(port), caCertHostPath: ca.certHostPath, policy };
    logger.info(`${logLabel} MITM listener ready`, {
      integrationId: spec.integrationId,
      localUrl: listener.proxyUrl(),
      runnerProxyUrl: egressCtx.proxyUrl,
    });
  } else if (spec.egress) {
    // No injection plan, but the runner declares an outbound surface — give it
    // a plain CONNECT egress route (policy + SSRF floor, NO TLS termination,
    // NO cert mint). `caCertHostPath: null` tells the adapter to skip the CA
    // env block + cert delivery.
    const listener = createIntegrationEgressListener({
      host: adapterCtx.listenerBindHost,
      resolveHostFn: bundleFetchOpts.resolveHostFn,
      egressPolicy: policy,
      isPeerAllowed,
      onEvent: (event) =>
        logger.info(`${logLabel} egress event`, { integrationId: spec.integrationId, ...event }),
    });
    await listener.ready;
    params.mitmListeners.push(listener);
    const port = listener.address().port;
    egressCtx = { proxyUrl: adapterCtx.proxyUrlFor(port), caCertHostPath: null, policy };
    logger.info(`${logLabel} egress listener ready`, {
      integrationId: spec.integrationId,
      localUrl: listener.proxyUrl(),
      runnerProxyUrl: egressCtx.proxyUrl,
    });
  }

  // Fetch the integration's own archive (it carries the server payload), keyed by the
  // integration id itself: never some other package's bytes in a code-execution position.
  const bytes = await fetchBundleBytes(
    spec.integrationId,
    spec.manifest.server?.version,
    bundleFetchOpts,
  );
  const root = await extractBundle(bytes, spec.namespace);
  const server = spec.manifest.server;
  if (server?.type === "binary" && server.entry_point) {
    await makeBundleEntryExecutable(root, server.entry_point);
  }

  const spawnStart = performance.now();
  const spawnedIntegration = await adapter.spawn({
    runId,
    spec,
    bundleRoot: root,
    egress: egressCtx,
    workspaceHandle: params.workspaceHandle,
    // Scrub ONCE, at the point third-party bytes enter the process, so both
    // consumers get the same masked line. Scrubbing only the report copy left
    // the operator's log aggregator holding the raw line — a wider audience,
    // not a narrower one, than the report the scrub was written for.
    onStderrLine: (raw) => {
      const line = scrubStderrLine(raw);
      logger.info(`${logLabel} integration stderr`, { integrationId: spec.integrationId, line });
      if (params.stderrTail) {
        params.stderrTail.push(line);
        if (params.stderrTail.length > STDERR_TAIL_MAX_LINES) params.stderrTail.shift();
      }
    },
  });

  const spawnMs = performance.now() - spawnStart;

  const connectStart = performance.now();
  const client = new Client(
    { name: "appstrate-sidecar-integration-host", version: "0.1.0" },
    // Advertise MCP Roots capability when the spec declares a workspace
    // mount and the launching orchestrator carried a handle. The server
    // (local server runner) can then call roots/list to discover the
    // shared workspace root and bound its filesystem operations to it.
    // SOTA-consistent: cyanheads/git-mcp-server, modelcontextprotocol/
    // servers/filesystem all rely on the Roots protocol for boundary
    // discovery instead of trusting CWD or hardcoded paths.
    //
    // `listChanged: false` is deliberate: the workspace boundary is
    // static for the lifetime of a run — the orchestrator mounts a
    // single per-run volume at boot and never reconfigures it. Setting
    // `true` would force every Roots-aware server to subscribe to a
    // notification channel that will never fire. If multi-root or
    // dynamic remounting ever lands, flip this to `true` and emit
    // `notifications/roots/list_changed` from the mount-change path.
    spec.workspaceMount && params.workspaceHandle
      ? { capabilities: { roots: { listChanged: false } } }
      : undefined,
  );
  if (spec.workspaceMount && params.workspaceHandle) {
    const rootUri = `file://${spec.workspaceMount.mount}`;
    client.setRequestHandler(ListRootsRequestSchema, async () => ({
      roots: [
        {
          uri: rootUri,
          name: "workspace",
          _meta: {
            "dev.appstrate/workspace": {
              access: spec.workspaceMount!.access,
            },
          },
        },
      ],
    }));
  }
  const connectPromise = client.connect(spawnedIntegration.transport);
  // If the timeout wins the race, `connectPromise` is orphaned and may reject
  // later (once the hung transport finally errors) — attach a no-op catch so
  // that late rejection never surfaces as an unhandledRejection.
  connectPromise.catch(() => {});
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error("MCP connect timeout (30s)")), 30_000);
    timeoutId.unref?.();
  });
  try {
    await Promise.race([connectPromise, timeoutPromise]);
  } catch (err) {
    // Connect failed or timed out: reclaim the just-spawned runtime by closing
    // its transport (the adapter's subprocess/container exits with it) so a
    // hung MCP server doesn't leak a runtime for the whole run. Best-effort —
    // the original error is what the caller must see.
    await spawnedIntegration.transport.close().catch(() => {});
    throw err;
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
  const connectMs = performance.now() - connectStart;
  const base = wrapClient(client, spawnedIntegration.transport, toolTimeoutMsFromEnv());
  // A MITM-delivered runner's upstream requests are journaled by the listener, one row each; any
  // other runner's are invisible to the sidecar, so each `tools/call` it answers is one row.
  const journaled = params.journal && !mitmMounted ? journalToolCalls(base, params.journal) : base;
  const wrapped = params.onCredentialRejected
    ? reportCredentialRejections(journaled, params.onCredentialRejected)
    : journaled;
  params.clients.push(wrapped);

  return {
    wrapped,
    mitmSource: mitmMounted ? params.source : null,
    spawnMs,
    connectMs,
    ...(spawnedIntegration.diagnosticId ? { diagnosticId: spawnedIntegration.diagnosticId } : {}),
  };
}

/**
 * Register a started local integration's client on the host. Returns the
 * namespace the host actually allocated (may be a disambiguated suffix) and
 * the number of tools the registration added.
 */
async function registerLocalIntegration(
  host: McpHost,
  spec: IntegrationSpawnSpec,
  wrapped: AppstrateMcpClient,
  filters: {
    /**
     * Allowlist for `host.register`. `undefined` = no allowlist (AFPS §4.4
     * wildcard). `[]` exposes nothing, which {@link assertIntegrationExposesTools}
     * then turns into a failed boot.
     */
    allowedTools: readonly string[] | undefined;
    /**
     * R8a defensive filter — `manifest.hidden_tools` echoed back from the
     * platform via `IntegrationSpawnSpec.hiddenTools`. The host applies it
     * after the allowlist to defend against fixtures / direct DB writes
     * that bypass install-time catalog resolution. `undefined` / empty =
     * no extra filtering.
     */
    hiddenTools?: readonly string[];
    /** `IntegrationSpawnSpec.blockedTools`: names the space blocks. */
    blockedTools?: readonly string[];
  },
): Promise<{ allocatedNs: string; toolCount: number; unavailable: HostUnavailableTool[] }> {
  const sizeBefore = host.routeCount();
  const { namespace: allocatedNs, unavailable } = await host.register({
    integrationId: spec.integrationId,
    namespace: spec.namespace,
    client: wrapped,
    connection: spec.connection,
    ...(filters.allowedTools !== undefined ? { allowedTools: filters.allowedTools } : {}),
    ...((filters.hiddenTools?.length ?? 0) > 0 ? { hiddenTools: filters.hiddenTools } : {}),
    blockedTools: filters.blockedTools,
  });
  return { allocatedNs, toolCount: host.routeCount() - sizeBefore, unavailable };
}

/** Every string of a JSON value, property names included, as the tool receives them. */
function stringsOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringsOf);
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) => [key, ...stringsOf(item)]);
}

/**
 * Refuse an agent's tool call whose arguments carry a `{{key}}` placeholder of the connection's
 * login inputs.
 *
 * While a login runs, the runner's MITM listener replaces `{{key}}` with the login secret in every
 * request the runner sends to the auth's authorized URIs: it cannot tell the login tool's requests
 * from a parallel tool call's. The login tool is called by the sidecar with no arguments, so its
 * placeholders are its own code's; an agent call that names one would have the secret substituted
 * into a request of its choosing and read it back from the response. Refused whether or not a
 * login is running, so a call already in flight when one starts is covered.
 */
export function refuseLoginPlaceholders(
  client: AppstrateMcpClient,
  loginInputKeys: readonly string[],
): AppstrateMcpClient {
  const keys = new Set(loginInputKeys);
  return {
    ...client,
    async callTool(args, options) {
      const named = stringsOf(args.arguments)
        .flatMap((text) => unresolvedPlaceholders(text, {}))
        .find((key) => keys.has(key));
      if (named !== undefined) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Refused: the arguments contain the placeholder '{{${named}}}', reserved for this connection's login.`,
            },
          ],
        };
      }
      return client.callTool(args, options);
    },
  };
}

/**
 * One journal row per `tools/call` of a local MCP server whose upstream requests the sidecar does
 * not see: `host` NULL, method `POST`, and `200` for any answer of the server (a tool or JSON-RPC
 * error included), as the platform's MCP operation rows record the exchange (`mcp-over-proxy.ts`).
 */
export function journalToolCalls(
  client: AppstrateMcpClient,
  journal: CallJournal,
): AppstrateMcpClient {
  return {
    ...client,
    async callTool(args, options) {
      const started = performance.now();
      const startedAtMs = Date.now();
      const record = (outcome: string) =>
        journal({
          method: "POST",
          host: null,
          outcome,
          durationMs: performance.now() - started,
          startedAtMs,
          credential: null,
        });
      try {
        const result = await client.callTool(args, options);
        record("200");
        return result;
      } catch (err) {
        record(localToolCallFailureOutcome(err));
        throw err;
      }
    },
  };
}

function localToolCallFailureOutcome(err: unknown): string {
  if (err instanceof McpError) {
    if (err.code === ErrorCode.RequestTimeout) return "upstream_timeout";
    if (err.code === ErrorCode.ConnectionClosed) return "upstream_unreachable";
    return "200";
  }
  return findCause(err, (e) => e.name === "TimeoutError") !== undefined
    ? "upstream_timeout"
    : "upstream_unreachable";
}

/**
 * Fire `onRejected` on a credential-rejected tool result: servers whose
 * credential never crosses the MITM (SSH, env keys) have no 401 to observe.
 * The result is returned untouched.
 */
export function reportCredentialRejections(
  client: AppstrateMcpClient,
  onRejected: () => void,
): AppstrateMcpClient {
  return {
    ...client,
    async callTool(args, options) {
      const result = await client.callTool(args, options);
      if (isCredentialRejectedResult(result)) onRejected();
      return result;
    },
  };
}

/** Report a rejection like the MITM does on a 401 (forced refresh); fire-and-forget. */
function reportRejectedCredential(
  spec: IntegrationSpawnSpec,
  opts: BundleFetchOptions,
  credentialRevision: string | undefined,
): void {
  const { integrationId } = spec;
  const connectionId = spec.connection?.id;
  postIntegrationCredentialsRefresh(integrationId, connectionId, credentialRevision, opts).then(
    (res) =>
      logger.warn("integration credential rejected by the target — reported", {
        integrationId,
        connectionId,
        status: res.status,
      }),
    (err: unknown) =>
      logger.warn("integration credential rejection report failed", {
        integrationId,
        connectionId,
        error: err instanceof Error ? err.message : String(err),
      }),
  );
}

/**
 * No-silent-degradation guard: the agent author selected `spec.toolAllowlist`
 * tools, but only `added` of the server's native tools survived registration
 * (a selected tool can vanish if the server doesn't advertise it under the
 * declared name, or if no free exposed name is left for it). `added` counts
 * ONLY the spawned/remote server's tools — never the in-process
 * `api_call`/`api_upload` tools, which are registered separately.
 * Those synthetic names ARE part of `spec.toolAllowlist` (the agent selects
 * them like any other tool), so they must be discounted from the requested set
 * before comparing — otherwise every agent that selects `api_call` alongside a
 * native tool gets a spurious "1 selected tool unavailable" warning.
 * Surface the shortfall as a `warn` breadcrumb so it reaches the boot report
 * and run logs instead of the LLM silently behaving as if the tool was never
 * authorised. Non-fatal by design: an optional tool that the upstream dropped
 * shouldn't abort an otherwise-healthy run.
 */
export function pushUnavailableToolBreadcrumb(
  spec: IntegrationSpawnSpec,
  unavailable: readonly HostUnavailableTool[],
  breadcrumbs: IntegrationBootBreadcrumb[],
): void {
  if (unavailable.length === 0) return;
  // The selection, plus any gated tool outside it: the denominator never falls below the shortfall.
  const requested = new Set([
    ...(nativeToolAllowlist(spec) ?? []),
    ...unavailable.map(({ name }) => name),
  ]).size;
  // Server-controlled names reach the run log: only plain tokens are quoted.
  const quotable = unavailable.filter(({ name }) => isMcpToolName(name));
  const shown = quotable.slice(0, UNAVAILABLE_TOOLS_NAMED_MAX);
  const named = shown
    .map(({ name, reason, detail }) => `${name} (${reason}${detail ? `: ${detail}` : ""})`)
    .join(", ");
  // Unquotable names are counted in the rest.
  const rest = unavailable.length - shown.length;
  breadcrumbs.push({
    message:
      `${specTag(spec)}: ${unavailable.length}/${requested} selected tool(s) unavailable` +
      (named ? `: ${named}${rest > 0 ? ` +${rest} more` : ""}` : ""),
    level: "warn",
    data: {
      integrationId: spec.integrationId,
      ...connectionLabelOf(spec),
      requested,
      missing: unavailable.length,
    },
  });
}

/** Tools named in one breadcrumb; the rest are counted. */
const UNAVAILABLE_TOOLS_NAMED_MAX = 20;

/** The unavailable tools as the platform and the agent receive them: the host's `detail` stays in the run log. */
function toWireUnavailable(unavailable: readonly HostUnavailableTool[]): UnavailableTool[] {
  return unavailable.map(({ name, reason }) => ({ name, reason }));
}

/**
 * The allowlist the integration's own server is asked for: the synthetic `api_call`/`api_upload`
 * names sit in the selection but are registered by the in-process api_call server, never listed
 * by the upstream, so they would only read as unavailable.
 */
function nativeToolAllowlist(spec: IntegrationSpawnSpec): readonly string[] | undefined {
  return spec.toolAllowlist?.filter((name) => !isSyntheticApiToolName(name));
}

/**
 * Tell the platform what a run's upstream could not expose, plus (remote only) what it listed so
 * the platform can snapshot the definitions. Never throws: a refused or failed report costs the
 * run nothing but its degraded marking, and the boot awaits it so a short run cannot end first.
 */
async function reportToolsObserved(
  spec: IntegrationSpawnSpec,
  listed: readonly unknown[] | undefined,
  unavailable: readonly HostUnavailableTool[],
  opts: BundleFetchOptions,
): Promise<void> {
  const observed = {
    ...(listed && capObservedTools(listed)),
    unavailable: toWireUnavailable(unavailable.slice(0, OBSERVED_TOOLS_MAX_COUNT)),
  };
  const ctx = { integrationId: spec.integrationId, connectionId: spec.connection?.id };
  try {
    const res = await postIntegrationToolsObserved(
      spec.integrationId,
      spec.connection?.id,
      observed,
      opts,
    );
    if (!res.ok)
      logger.warn("integration tools-observed report refused", { ...ctx, status: res.status });
  } catch (err) {
    logger.warn("integration tools-observed report failed", {
      ...ctx,
      error: getErrorMessage(err),
    });
  }
}

/**
 * Names hidden only from an integration's native MCP upstream. When a selected
 * api capability is attached as a trusted in-process tool, its canonical
 * name is reserved for that synthetic descriptor; otherwise a same-named
 * native tool would take the name first and force the trusted tool onto an
 * unselectable `_2` suffix. Manifest hidden_tools remain part of the set.
 */
export function hiddenToolsForNativeUpstream(
  spec: IntegrationSpawnSpec,
): readonly string[] | undefined {
  const hidden = new Set(spec.hiddenTools ?? []);
  for (const apiCall of spec.apiCalls ?? []) {
    hidden.add(apiCall.toolName);
    if ((apiCall.uploadProtocols?.length ?? 0) > 0) {
      hidden.add(apiCall.toolName.replace(/^api_call/, "api_upload"));
    }
  }
  return hidden.size > 0 ? [...hidden] : undefined;
}

/**
 * Whether the spec's entire surface is the in-process `api_call` server. The
 * resolver signals it with `sourceKind: "none"` AND an absent
 * `manifest.server`; both are checked because a hand-written spec in a test
 * may set only one.
 */
function isServerlessSpec(spec: IntegrationSpawnSpec): boolean {
  return spec.sourceKind === "none" || !spec.manifest.server;
}

/**
 * Actionable reason string for a declared integration that ended registration
 * with zero callable tools. Branches on the selection form rather than always
 * blaming the agent's `tools` key: under the wildcard the author already
 * selected everything, so an empty surface is integration-side.
 */
function zeroToolReason(spec: IntegrationSpawnSpec): string {
  const key = `integrations_configuration["${spec.integrationId}"].tools`;
  if (spec.toolAllowlist === undefined) {
    return `0 tools registered under tools: "*" — nothing callable. The agent selected every upstream tool, so ${key} is not the problem: integration ${spec.integrationId} advertised no tool, or its manifest's hidden_tools suppressed all of them.`;
  }
  return isServerlessSpec(spec)
    ? `api_call exposed 0 tools — nothing callable. Check ${key} (a serverless integration must list "api_call").`
    : `0 tools registered — nothing callable. Check ${key} (it must list at least one tool this integration advertises).`;
}

/**
 * Boot contract: a declared integration that exposes no callable tool did not
 * launch as declared, so it fails the run.
 *
 * The contract behind `INTEGRATIONS_TO_SPAWN_JSON` is "declared ⇒ callable" —
 * the agent's prompt was written against that surface. A `warn` breadcrumb is
 * not enough: it goes to the platform run log, never into the model's context.
 *
 * Throwing routes the spec through the per-spec catch in
 * {@link bootIntegrations}, which records it in `failed[]` — the SAME abort
 * path a spawn/connect failure takes. No second failure mechanism.
 *
 * `unavailable` is the exception: a surface emptied because each selected tool is unavailable
 * (blocked or unapproved in the space, no longer listed) is a degraded run, reported as such,
 * not a misconfigured one — the run goes on without this integration's tools.
 */
export function assertIntegrationExposesTools(
  spec: IntegrationSpawnSpec,
  toolCount: number,
  unavailable: readonly UnavailableTool[] = [],
): void {
  if (toolCount > 0 || unavailable.length > 0) return;
  throw new Error(zeroToolReason(spec));
}

/**
 * Success breadcrumb for the serverless (`sourceKind: "none"`) branch, where
 * the in-process `api_call` server is the integration's entire surface.
 *
 * Only ever called with `toolCount > 0`: {@link bootIntegrations} runs
 * {@link assertIntegrationExposesTools} first. Move that gate and you must
 * bring a zero case back here, or the run log will read `ready (0 tools)`.
 */
export function pushServerlessReadyBreadcrumb(
  spec: IntegrationSpawnSpec,
  toolCount: number,
  durationMs: number,
  breadcrumbs: IntegrationBootBreadcrumb[],
): void {
  breadcrumbs.push({
    message: `${specTag(spec)}: api_call ready (${durationMs}ms, ${toolCount} tool${toolCount === 1 ? "" : "s"})`,
    level: "info",
    data: {
      integrationId: spec.integrationId,
      ...connectionLabelOf(spec),
      kind: "serverless",
      durationMs,
      toolCount,
    },
  });
}

/**
 * How many connections prepare at once during boot. Bounded because each local
 * runner in flight is a `docker` CLI child process inside the sidecar's own
 * cgroup (`SIDECAR_MEMORY_BYTES`, `SIDECAR_NANO_CPUS`), and every connection
 * draws on the run token's shared `/internal/*` rate limit.
 */
const INTEGRATION_BOOT_CONCURRENCY = 8;

type BoundConnection = NonNullable<IntegrationSpawnSpec["connection"]>;

/** What a connection's preparation left for its registration to pick up. */
type PreparedConnection = {
  /** Runner stderr captured so far; the runner keeps appending to it. */
  stderrTail: string[];
  prepareMs: number;
} & (
  | { ok: false; error: unknown }
  | {
      ok: true;
      /** Absent for an unauthenticated integration (AFPS §7.2). */
      connection: BoundConnection | undefined;
      /** The connection's ONE credentials source, shared by every consumer. */
      source: IntegrationCredentialsSource | null;
      upstream:
        | { kind: "serverless" }
        | {
            kind: "remote";
            client: AppstrateMcpClient;
            authKey: string | null;
            listBudgetMs: number;
          }
        | { kind: "local"; started: StartedLocalIntegration };
    }
);

/**
 * Boot each spec (one per bound connection): prepare them concurrently, register the surviving
 * ones in spec order on a shared {@link McpHost}, and return the materialised tool list. Per-connection
 * failures are captured in `result.failed` so a single broken connection
 * doesn't black-hole the entire run. The one fatal exception is runtime
 * adapter selection (no adapter → nothing can spawn): that rethrows.
 */
export async function bootIntegrations(
  specs: IntegrationSpawnSpec[],
  bundleFetchOpts: BundleFetchOptions & {
    /** The run's call reporter: every upstream call of every connection is journaled there. */
    callReporter: CallReporter;
  },
  /**
   * Credential-proxy core deps for the generic `api_call` tool. Built once
   * per run by `server.ts` and shared with `createApp` (same blob store).
   * When omitted (tests / api_call-less runs) the in-process api_call
   * server is skipped — a spec that declares `apiCall` is logged + dropped.
   * Its token budget and blob store also bound third-party MCP tool results.
   */
  apiCallDeps?: ApiCallToolDeps,
  /** Called once the adapter is prepared, before any runner spawns. */
  onAdapterPrepared?: (adapter: IntegrationRuntimeAdapter) => void,
): Promise<BootIntegrationsResult> {
  const host = new McpHost({
    onLog: (event) =>
      logger.info("integration host event", {
        source: event.source,
        level: event.level,
        data: event.data,
      }),
    // Same budget and blob store as api_call: one inline cap, one run budget.
    ...(apiCallDeps ? { outputBudget: apiCallDeps } : {}),
  });
  const spawned: BootIntegrationsResult["spawned"] = [];
  const failed: BootIntegrationsResult["failed"] = [];
  const breadcrumbs: IntegrationBootBreadcrumb[] = [];
  const clients: AppstrateMcpClient[] = [];
  const mitmListeners: MitmListenerHandle[] = [];
  const reports: Promise<void>[] = [];
  // One journal per connection (or none: an unauthenticated integration), over the run's reporter.
  const journalOf = (
    spec: IntegrationSpawnSpec,
    source: IntegrationCredentialsSource | null,
  ): CallJournal =>
    connectionCallJournal(bundleFetchOpts.callReporter, {
      integrationId: spec.integrationId,
      connectionId: spec.connection?.id ?? null,
      source,
    });

  // RUN_ID labels docker runner containers for the orphan reaper; a process-mode sidecar lacks
  // it. NEVER derive it from RUN_TOKEN: labels are readable by anyone who can reach the daemon.
  const runId = bundleFetchOpts.runId ?? `nosrunid-${randomUUID().slice(0, 8)}`;

  // Pick the runtime backend from `INTEGRATION_RUNTIME_ADAPTER`, pinned by the
  // launching orchestrator — no probing. The selection logic is in
  // {@link selectIntegrationRuntimeAdapter}; a new backend (podman, say) is a new
  // `integration-runtime-adapter-*.ts` module that calls
  // `registerIntegrationRuntimeAdapter()`.
  let adapter: IntegrationRuntimeAdapter;
  try {
    adapter = selectIntegrationRuntimeAdapter();
  } catch (err) {
    logger.error("integration runtime adapter selection failed", {
      runId,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
  // ─── MITM run-CA mint, raced with adapter.prepare ───
  // The CA mint (openssl keygen + self-sign, ~100 ms) only needs the runId;
  // it has no dependency on the adapter context, so it runs concurrently
  // with `adapter.prepare` instead of serializing after it — the agent's
  // boot-report gate waits on the slower of the two, not their sum. The
  // result is awaited (with its breadcrumb) right after the adapter phase.
  const mitmIntegrationCount = specs.filter(
    (s) => s.httpDeliveryAuths && Object.keys(s.httpDeliveryAuths).length > 0,
  ).length;
  const caStart = performance.now();
  const runCaPromise = mitmIntegrationCount > 0 ? prepareRunCa(runId, "afps-ca-") : null;
  // Rejection is handled at the await below; this guard only prevents an
  // unhandled-rejection crash if adapter.prepare throws first.
  runCaPromise?.catch(() => {});

  const adapterPrepareStart = performance.now();
  const adapterCtx = await adapter.prepare(runId);
  const adapterPrepareMs = performance.now() - adapterPrepareStart;
  onAdapterPrepared?.(adapter);
  // Decode the workspace handle once for the whole run — same handle is
  // shared by every opt-in integration runner. The agent already has
  // the underlying workspace mounted; this surfaces it to the local server
  // runners that declared `_meta["dev.appstrate/workspace"]`.
  const workspaceHandle = decodeWorkspaceHandle();
  if (workspaceHandle) {
    breadcrumbs.push({
      message: `shared workspace available (${workspaceHandle.kind})`,
      level: "info",
      data:
        workspaceHandle.kind === "volume"
          ? { kind: workspaceHandle.kind, name: workspaceHandle.name }
          : { kind: workspaceHandle.kind, path: workspaceHandle.path },
    });
  }
  logger.info("integration runtime selected", {
    adapter: adapter.id,
    listenerBindHost: adapterCtx.listenerBindHost,
    integrations: specs.length,
  });
  breadcrumbs.push({
    message: `runtime adapter: ${adapter.id}`,
    level: "info",
    data: { adapter: adapter.id, prepareMs: Math.round(adapterPrepareMs) },
  });

  // ─── MITM bring-up (run-CA + cert minter) ───
  // The CA was minted once per run (kicked off above, concurrent with the
  // adapter phase), regardless of how many integrations need it.
  // Per-connection listeners share the same minter (lazily creates leaf
  // certs per upstream SNI host). The CA cert PEM lands on local fs so
  // the adapter can ferry it into each runner's trust store.
  let runCa: RunCaMaterials | null = null;
  if (runCaPromise) {
    try {
      runCa = await runCaPromise;
      const caMs = Math.round(performance.now() - caStart);
      logger.info("integration MITM CA minted", {
        runId,
        integrations: mitmIntegrationCount,
        caCertPath: runCa.certHostPath,
        notAfter: runCa.bundle.notAfter,
      });
      breadcrumbs.push({
        message: `MITM CA minted (${mitmIntegrationCount} integration${mitmIntegrationCount === 1 ? "" : "s"}, ${caMs}ms)`,
        level: "info",
        data: { integrations: mitmIntegrationCount, durationMs: caMs },
      });
    } catch (err) {
      // CA bring-up failed — every MITM integration will fail to register
      // below and land in `failed`, which aborts the run. We log + breadcrumb
      // the root cause here so the per-connection failures downstream are
      // attributable (typically openssl missing from the sidecar image).
      //
      // Scrubbed for the same reason the per-spec catch below is: this message
      // is not all sidecar-authored — openssl's workdir errors quote the path
      // they were handed — and it lands on the UNAUTHENTICATED
      // `GET /integrations/boot-report`, verbatim, twice (crumb message + data).
      const msg = scrubSecretMaterial(err instanceof Error ? err.message : String(err));
      logger.warn("integration MITM CA bring-up failed; HTTP-delivery integrations will skip", {
        runId,
        error: msg,
      });
      breadcrumbs.push({
        message: `MITM CA bring-up failed: ${msg}`,
        level: "warn",
        data: { error: msg },
      });
    }
  }

  // ─── Per-connection boot, in two phases ───
  // PREPARE is the slow, independent part of a connection: its credentials
  // fetch, then a remote MCP handshake or a local runner's spawn + connect.
  // It touches no shared state but the append-only teardown collectors, so
  // connections prepare concurrently and the boot costs its slowest wave
  // rather than the sum of every connection.
  //
  // REGISTER then runs one connection at a time, in spec order: `McpHost`
  // allocates namespaces and sibling tool names by arrival, so the order is
  // what keeps a run's tool names — and its report — identical from one boot
  // to the next, whichever connection happened to answer first.
  const prepareConnection = async (spec: IntegrationSpawnSpec): Promise<PreparedConnection> => {
    const prepareStart = performance.now();
    // Bounded tail of the runner's stderr, folded into the failure
    // report below so the real cause (an OAuth 405, a crashed module, …)
    // reaches operators instead of living only in `docker logs`.
    const stderrTail: string[] = [];
    const settle = <T extends object>(outcome: T) => ({
      ...outcome,
      stderrTail,
      prepareMs: performance.now() - prepareStart,
    });
    try {
      // Absent for an unauthenticated integration (AFPS §7.2): no source, nothing injected.
      const connection = spec.connection;
      // ─── ONE shared credentials source per bound connection ───
      // The Source/Sink model (see integration-credentials-source.ts header):
      // a single source feeds every consumer of this connection's credentials
      // — the MITM listener, the api_call adapter, and the connect-login hook.
      // Sharing it is what makes a connect.tool run-start session (installed via
      // `setSessionOutputs`) visible to api_call on the same authKey, and keeps
      // the refresh dedup / cooldown / re-login handler coherent across sinks.
      // Created (and its initial credentials fetched) exactly once here.
      const hasApiCall = (spec.apiCalls?.length ?? 0) > 0;
      const hasHttpDelivery =
        spec.httpDeliveryAuths !== undefined && Object.keys(spec.httpDeliveryAuths).length > 0;
      const needsSource = hasHttpDelivery || hasApiCall || spec.sourceKind === "remote";
      if (!connection && (hasHttpDelivery || hasApiCall)) {
        throw new Error("agent-run spawn spec delivers a credential but binds no connection");
      }
      const source =
        needsSource && connection
          ? createIntegrationCredentialsSource({
              integrationId: spec.integrationId,
              connectionId: connection.id,
              platformApiUrl: bundleFetchOpts.platformApiUrl,
              runToken: bundleFetchOpts.runToken,
              initialPayload: await fetchInitialIntegrationCredentials(
                spec.integrationId,
                connection.id,
                bundleFetchOpts,
              ),
            })
          : null;

      // Serverless integration (api_call-only, no MCP server): nothing to
      // start, the in-process api_call server registered below is its surface.
      if (isServerlessSpec(spec)) {
        return settle({ ok: true as const, connection, source, upstream: { kind: "serverless" } });
      }

      // ─── Remote HTTP MCP path ───
      // When the spawn-spec declares `sourceKind: "remote"` the integration
      // is a managed remote MCP (e.g. Google's gmailmcp.googleapis.com).
      // No bundle to fetch, no runner to spawn, no MITM listener — the
      // sidecar opens a Streamable HTTP client directly and injects the
      // Bearer token per-request from the credentials source. Trade-off:
      // no per-tool upstream URL can be enforced through a hosted MCP —
      // the upstream decides.
      if (spec.sourceKind === "remote") {
        const connectStart = performance.now();
        const { client, authKey } = spec.manifest.server?.platformEndpoint
          ? { client: await connectPlatformIntegration(spec, bundleFetchOpts), authKey: null }
          : await connectRemoteHttpIntegration(spec, source, journalOf(spec, source));
        // On the caller-owned teardown collector as soon as it is open, so a
        // failed registration still closes the Streamable HTTP client.
        clients.push(client);
        return settle({
          ok: true as const,
          connection,
          source,
          upstream: {
            kind: "remote",
            client,
            authKey,
            listBudgetMs: Math.max(
              0,
              Math.floor(REMOTE_PROVISION_TIMEOUT_MS - (performance.now() - connectStart)),
            ),
          },
        });
      }

      // ─── SINGLE spawn→connect pipeline (shared with connect-run) ──────────
      // MITM is created only when the CA came up AND this integration declared
      // `delivery.http`. `mitmSource` is returned so the connect-login hook
      // (run-start acquisition, below) drives `setSessionOutputs` on the same
      // source the MITM listener reads from. `spec.egress` is the
      // fallback: a no-injection runner that still needs an outbound route gets
      // a plain CONNECT egress listener instead.
      const wantsMitm =
        spec.httpDeliveryAuths !== undefined && Object.keys(spec.httpDeliveryAuths).length > 0;
      const started = await startLocalIntegration({
        spec,
        runId,
        adapter,
        adapterCtx,
        bundleFetchOpts,
        source,
        ca: runCa,
        workspaceHandle,
        wantsMitm,
        logLabel: "integration",
        onCredentialRejected: () =>
          reportRejectedCredential(spec, bundleFetchOpts, source?.snapshot().credentialRevision),
        journal: journalOf(spec, source),
        clients,
        mitmListeners,
        stderrTail,
      });
      return settle({
        ok: true as const,
        connection,
        source,
        upstream: { kind: "local", started },
      });
    } catch (error) {
      return settle({ ok: false as const, error });
    }
  };

  // ─── generic api_call tool ───
  // Independent of how (or whether) the integration spawns a server:
  // read the SHARED source above, then host the generic `api_call` (+
  // optional `api_upload`) tools as
  // a TRUSTED in-process MCP server on the same McpHost as every
  // spawned/remote integration — OUTSIDE any spawned container, so the
  // server code never sees the credential. One pipeline → McpHost owns
  // the namespacing (`{ns}__api_call`) + name validation. Two modes:
  //  - serverless (`apiCall` block, no `spec.manifest.server`): the first
  //    api_call allocates the namespace (`intoNamespace` omitted) and the
  //    integration does ONLY this, skipping spawn.
  //  - attachable (additive on a spawned/remote server): pass the server's
  //    ALLOCATED namespace so `{ns}__api_call` sits next to the native
  //    tools under one namespace.
  // Returns the number of tools added so callers can sum the tool count.
  const attachApiCall = async (
    spec: IntegrationSpawnSpec,
    connection: BoundConnection | undefined,
    source: IntegrationCredentialsSource | null,
    intoNamespace?: string,
  ): Promise<number> => {
    const apiCalls = spec.apiCalls ?? [];
    if (apiCalls.length === 0) return 0;
    if (!apiCallDeps) {
      logger.warn("integration declares api_call but sidecar has no proxy deps; skipping", {
        integrationId: spec.integrationId,
      });
      return 0;
    }
    if (!source || !connection) {
      throw new Error(
        `Integration ${spec.integrationId} declares api_call without a bound credentials source`,
      );
    }
    // The SHARED source serves every auth; each api_call entry binds its own
    // auth via a per-auth adapter reading from that same source.
    let total = 0;
    // A serverless multi-auth integration has no MCP upstream to allocate
    // its namespace, so the first api_call registration allocates it and
    // every later auth merges into that exact namespace (collision suffix
    // included). Registered on its own, a later auth would repeat this
    // connection's label in the slot, which McpHost refuses.
    let sharedNamespace = intoNamespace;
    for (const apiCall of apiCalls) {
      const credAdapter = createApiCallCredentialAdapter({
        source,
        authKey: apiCall.authKey,
        declaredUris: apiCall.authorizedUris,
        ...(apiCall.allowAllUris ? { allowAllUris: true } : {}),
      });
      const integ: ApiCallIntegrationConfig = {
        namespace: spec.namespace, // McpHost.register normalises it
        integrationId: spec.integrationId,
        connectionId: connection.id,
        toolName: apiCall.toolName,
        declaredUris: apiCall.authorizedUris,
        ...(spec.manifest.server?.url
          ? {
              mcpEndpoint: {
                url: spec.manifest.server.url,
                ...(spec.manifest.server.transport
                  ? { transport: spec.manifest.server.transport }
                  : {}),
              },
            }
          : {}),
        fetchCredentials: credAdapter.fetchCredentials,
        refreshCredentials: credAdapter.refreshCredentials,
        journal: journalOf(spec, source),
        // Resumable-upload protocols the manifest declared (plumbed via
        // the spawn resolver). When non-empty the factory also emits an
        // `api_upload` tool; the agent-side resolver drives it.
        ...(apiCall.uploadProtocols && apiCall.uploadProtocols.length > 0
          ? { uploadProtocols: apiCall.uploadProtocols }
          : {}),
      };
      const defs = createApiCallToolDefs(integ, apiCallDeps);
      // `api_upload` cannot execute without its api_call sibling. Preserve
      // the useful asymmetric hidden_tools semantics: hiding only upload
      // leaves api_call available, while hiding api_call also hides every
      // companion emitted by this auth-scoped definition set.
      const effectiveHiddenTools = new Set(spec.hiddenTools ?? []);
      if (effectiveHiddenTools.has(apiCall.toolName)) {
        for (const def of defs) effectiveHiddenTools.add(def.descriptor.name);
      }
      const pair = await createInProcessPair(defs, {
        serverInfo: {
          name: `appstrate-api-call-${specTag(spec)}-${apiCall.toolName}`,
          version: "1",
        },
      });
      const wrapped = wrapClient(pair.client, { close: () => pair.close() });
      const sizeBefore = host.routeCount();
      const merging = sharedNamespace !== undefined;
      const { namespace: allocatedNamespace } = await host.register({
        integrationId: spec.integrationId,
        namespace: spec.namespace,
        client: wrapped,
        connection,
        trusted: true,
        allowedTools: defs.map((d) => d.descriptor.name),
        // `hidden_tools` is a runtime boundary, not merely catalog/UI
        // metadata. Synthetic api_call/api_upload descriptors go through
        // the same defensive filter as spawned/remote MCP tools.
        ...(effectiveHiddenTools.size > 0 ? { hiddenTools: [...effectiveHiddenTools] } : {}),
        ...(sharedNamespace ? { intoNamespace: sharedNamespace } : {}),
      });
      sharedNamespace ??= allocatedNamespace;
      const count = host.routeCount() - sizeBefore;
      clients.push(wrapped);
      total += count;
      logger.info("integration api_call registered (in-process)", {
        integrationId: spec.integrationId,
        ...connectionLabelOf(spec),
        namespace: allocatedNamespace,
        authKey: apiCall.authKey,
        toolName: apiCall.toolName,
        attached: merging,
        toolCount: count,
      });
    }
    return total;
  };

  const prepared = await mapWithConcurrency(specs, INTEGRATION_BOOT_CONCURRENCY, prepareConnection);

  for (const [index, spec] of specs.entries()) {
    const prep = prepared[index]!;
    const { stderrTail } = prep;
    // A connection's own time: its preparation plus its registration, without
    // the wait for the connections registered before it.
    const registerStart = performance.now();
    const elapsedMs = () => Math.round(prep.prepareMs + performance.now() - registerStart);
    try {
      if (!prep.ok) throw prep.error;
      const { connection, source, upstream } = prep;
      const nativeHiddenTools = hiddenToolsForNativeUpstream(spec);

      if (upstream.kind === "serverless") {
        const apiCallToolCount = await attachApiCall(spec, connection, source);
        const ms = elapsedMs();
        // Contract gate FIRST, breadcrumb second — otherwise a single failure
        // prints the same diagnosis twice, at `warn` here and at `error` from
        // the catch.
        assertIntegrationExposesTools(spec, apiCallToolCount);
        pushServerlessReadyBreadcrumb(spec, apiCallToolCount, ms, breadcrumbs);
        spawned.push({
          integrationId: spec.integrationId,
          namespace: spec.namespace,
          ...connectionLabelOf(spec),
          toolCount: apiCallToolCount,
        });
        continue;
      }

      if (upstream.kind === "remote") {
        const { client, authKey } = upstream;
        const sizeBefore = host.routeCount();
        const {
          namespace: allocatedNs,
          unavailable: unavailableTools,
          listed,
        } = await host.register({
          integrationId: spec.integrationId,
          namespace: spec.namespace,
          client,
          listSignal: AbortSignal.timeout(upstream.listBudgetMs),
          connection,
          // The tool allowlist applies here too — McpHost filters
          // tools/list before exposing them to the agent.
          allowedTools: nativeToolAllowlist(spec),
          // R8a defensive — `manifest.hidden_tools` is enforced at
          // runtime as well as at install-time, so a manifest-hidden
          // tool can never reach the agent via the remote MCP path.
          ...(nativeHiddenTools ? { hiddenTools: nativeHiddenTools } : {}),
          blockedTools: spec.blockedTools,
          approvedToolFingerprints: spec.approvedToolFingerprints,
        });
        const added = host.routeCount() - sizeBefore;
        pushUnavailableToolBreadcrumb(spec, unavailableTools, breadcrumbs);
        // Always reported, the platform's own endpoint included: the unavailable tools are the
        // only channel to the run's degraded marking (the platform records no snapshot for it).
        reports.push(reportToolsObserved(spec, listed, unavailableTools, bundleFetchOpts));
        // Attach the in-process api_call tool alongside the remote MCP's tools.
        const apiCallAdded = await attachApiCall(spec, connection, source, allocatedNs);
        assertIntegrationExposesTools(spec, added + apiCallAdded, unavailableTools);
        spawned.push({
          integrationId: spec.integrationId,
          namespace: allocatedNs,
          ...connectionLabelOf(spec),
          toolCount: added + apiCallAdded,
          ...(unavailableTools.length > 0
            ? { unavailableTools: toWireUnavailable(unavailableTools) }
            : {}),
        });
        logger.info("integration registered (remote http)", {
          integrationId: spec.integrationId,
          ...connectionLabelOf(spec),
          namespace: spec.namespace,
          // The origin only: the endpoint's path may itself be a capability.
          serverOrigin: originForLog(spec.manifest.server?.url),
          // AFPS §7.1 — surface the actual transport the sidecar
          // dispatched to so operators can audit which path executed.
          transport: spec.manifest.server?.transport,
          authKey,
          toolCount: added + apiCallAdded,
        });
        const ms = elapsedMs();
        breadcrumbs.push({
          message: `${specTag(spec)}: remote-http connect ${ms}ms · ready`,
          level: "info",
          data: {
            integrationId: spec.integrationId,
            ...connectionLabelOf(spec),
            kind: "remote-http",
            durationMs: ms,
            toolCount: added + apiCallAdded,
          },
        });
        continue;
      }

      const {
        wrapped: runnerClient,
        mitmSource,
        diagnosticId,
        spawnMs,
        connectMs,
      } = upstream.started;
      const {
        allocatedNs,
        toolCount: added,
        unavailable,
      } = await registerLocalIntegration(
        host,
        spec,
        // The login itself (below) keeps the unwrapped client: it passes no arguments.
        spec.connectLogin
          ? refuseLoginPlaceholders(runnerClient, Object.keys(spec.connectLogin.inputs))
          : runnerClient,
        {
          allowedTools: nativeToolAllowlist(spec),
          // R8a — propagate `hidden_tools` so the host filters them out at
          // runtime, regardless of whether install-time validation removed them.
          ...(nativeHiddenTools ? { hiddenTools: nativeHiddenTools } : {}),
          blockedTools: spec.blockedTools,
        },
      );
      pushUnavailableToolBreadcrumb(spec, unavailable, breadcrumbs);
      // Local sources have no snapshot: the report carries only `unavailable` (no `tools`), the
      // channel by which a run losing a selected tool is marked degraded.
      if (unavailable.length > 0) {
        reports.push(reportToolsObserved(spec, undefined, unavailable, bundleFetchOpts));
      }

      // ─── P2 — connect.tool `runAt: "run-start"` session acquisition ───
      // Only the login secret was stored at dashboard connect; mint the
      // session now by running the integration's login tool. The secret is
      // substituted proxy-side (never handed to tool code) and the captured
      // session header becomes injectable for the rest of the run via
      // `source.setSessionOutputs` (called inside runConnectLogin).
      //
      // A failure here throws into the outer catch → the integration lands
      // on `failed` and is NOT pushed to `spawned`; the agent gets a
      // tool-error if it tries to use it rather than a silent half-session.
      if (spec.connectLogin) {
        await runConnectLoginHook(spec, runnerClient, mitmSource, allocatedNs);
      }

      // Attach the in-process api_call tool alongside the spawned server's
      // native tools, under the same (allocated) namespace.
      const apiCallAdded = await attachApiCall(spec, connection, source, allocatedNs);

      assertIntegrationExposesTools(spec, added + apiCallAdded, unavailable);
      spawned.push({
        integrationId: spec.integrationId,
        namespace: allocatedNs,
        ...connectionLabelOf(spec),
        toolCount: added + apiCallAdded,
        ...(unavailable.length > 0 ? { unavailableTools: toWireUnavailable(unavailable) } : {}),
      });
      logger.info("integration registered", {
        integrationId: spec.integrationId,
        ...connectionLabelOf(spec),
        namespace: spec.namespace,
        adapter: adapter.id,
        ...(diagnosticId ? { diagnosticId } : {}),
        toolCount: added + apiCallAdded,
      });
      const loginPart = spec.connectLogin ? " · login" : "";
      breadcrumbs.push({
        message: `${specTag(spec)}: spawn ${Math.round(spawnMs)}ms · connect ${Math.round(connectMs)}ms${loginPart} · ready`,
        level: "info",
        data: {
          integrationId: spec.integrationId,
          ...connectionLabelOf(spec),
          kind: "local",
          adapter: adapter.id,
          spawnMs: Math.round(spawnMs),
          connectMs: Math.round(connectMs),
          durationMs: elapsedMs(),
          toolCount: added + apiCallAdded,
          ...(diagnosticId ? { diagnosticId } : {}),
        },
      });
    } catch (err) {
      // Scrub the failure message itself, not just the stderr tail appended
      // below. `msg` is third-party text on several paths — a `connect.tool`
      // login tool's own error prose (`parseLoginToolResult` surfaces it
      // verbatim), a `docker`/runner diagnostic that quotes back what it was
      // given, a platform error `detail`. All of it lands in `failed[].error`
      // and on a breadcrumb, both served by the UNAUTHENTICATED
      // `GET /integrations/boot-report` the agent container reads as its boot
      // gate. Scrubbing one half of a string the caller reads whole was the
      // bug.
      const msg = scrubSecretMaterial(err instanceof Error ? err.message : String(err));
      const ms = elapsedMs();
      // Append the runner's stderr tail so the boot report carries
      // the actual upstream cause, not just the transport-level symptom
      // (e.g. "MCP connect timeout (30s)" hiding an OAuth 405 underneath).
      const stderrSuffix =
        stderrTail.length > 0
          ? ` — runner stderr (last ${stderrTail.length} line${stderrTail.length > 1 ? "s" : ""}): ${stderrTail.join(" ⏎ ")}`
          : "";
      failed.push({
        integrationId: spec.integrationId,
        ...connectionLabelOf(spec),
        error: msg + stderrSuffix,
      });
      logger.warn("integration spawn failed", {
        integrationId: spec.integrationId,
        ...connectionLabelOf(spec),
        error: msg,
        ...(stderrTail.length > 0 ? { stderrTail } : {}),
      });
      breadcrumbs.push({
        message: `${specTag(spec)}: failed after ${ms}ms — ${msg}${stderrSuffix}`,
        level: "error",
        data: {
          integrationId: spec.integrationId,
          ...connectionLabelOf(spec),
          // Same `kind` the success crumbs carry — for the serverless
          // zero-tool case this is the only crumb that reports the mode.
          kind: isServerlessSpec(spec) ? "serverless" : "local",
          durationMs: ms,
          error: msg,
        },
      });
    }
  }

  // Each report is bounded by its own deadline and never rejects; the boot report is only
  // served once they landed, so the platform has them before a short run can end.
  await Promise.all(reports);

  const tools = host.buildTools();
  // Every spec exits the loop via exactly one path: success (→ spawned) or the
  // catch (→ failed), so `spawned.length + failed.length === specs.length`. The
  // run is healthy only when nothing failed — the agent reads `ok` to decide
  // whether to abort.
  const report: IntegrationBootReport = {
    ok: failed.length === 0,
    declaredConnections: specs.length,
    adapter: adapter.id,
    spawned,
    failed,
    breadcrumbs,
  };
  return {
    host,
    tools,
    spawned,
    failed,
    report,
    shutdown: async () => {
      await host.dispose().catch((err) => {
        logger.debug("integration host dispose failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
      for (const c of clients) {
        await c.close().catch((err) => {
          logger.debug("integration client close failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
      // Adapter teardown AFTER closing MCP clients — closing the client
      // ends the runner's stdio (subprocess EOF / docker-attach pipe
      // close → server exits → container/process exits). The adapter's
      // shutdown is the belt-and-suspenders path for misbehaving servers
      // that ignore stdin EOF.
      try {
        await adapter.shutdown();
      } catch (err) {
        logger.warn("integration adapter shutdown failed", {
          adapter: adapter.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      // Close MITM listeners after the runtimes are torn down — listeners
      // hold open per-SNI Bun.serve sockets + cached leaf certs.
      for (const l of mitmListeners) {
        try {
          await l.close();
        } catch {
          // ignore — listener already torn down via SIGTERM
        }
      }
      if (runCa) {
        try {
          await rm(runCa.certHostPath, { force: true });
        } catch {
          // ignore — best-effort
        }
        // Wipe the minter's on-disk session workdir (the staged CA *private
        // key*). On the process adapter os.tmpdir() is not tmpfs, so without
        // this the per-run CA signing key survives on the host.
        await runCa.minter.dispose();
      }
    },
  };
}

/**
 * P4 — ephemeral connect-run (`runAt: "link"`). Spawn ONE integration's MCP
 * server, mint a per-run CA + MITM listener for it, run its `login` MCP tool
 * exactly ONCE via {@link runConnectLogin} (the secret substituted proxy-side),
 * capture the resulting {@link CredentialBundle}, then tear EVERYTHING down.
 *
 * This is the sidecar-side primitive the platform's `ConnectToolExecutor`
 * binding drives in connect mode (see `runtime-pi/sidecar/server.ts`). It
 * reuses the SAME building blocks `bootIntegrations` uses for the agent-run
 * path (runtime adapter spawn + per-run CA/MITM source + McpHost register +
 * `runConnectLogin`) but for a single integration, and RETURNS the bundle
 * rather than installing a long-lived session for an agent run.
 *
 * Unlike the agent-run path, `runConnectOnce` THROWS on any failure (no
 * `failed[]` accumulation) — the caller maps the throw onto the connect-run's
 * error result. The teardown (`finally`) runs even on error so no listener /
 * subprocess / CA file leaks past this primitive.
 *
 * The bundle's `outputs` are never logged — the caller transports them on the
 * sentinel line only.
 */
export async function runConnectOnce(
  spec: IntegrationSpawnSpec,
  bundleFetchOpts: BundleFetchOptions,
): Promise<CredentialBundle> {
  const cl = spec.connectLogin;
  if (!cl) {
    throw new Error("runConnectOnce: spec has no connectLogin block");
  }
  const server = spec.manifest.server;
  if (!server) {
    throw new Error("runConnectOnce: spec has no manifest.server to spawn");
  }
  if (spec.sourceKind !== "local") {
    throw new Error("runConnectOnce: only local MCP integrations can run connect-login");
  }

  const runId = bundleFetchOpts.runId ?? `nosrunid-${randomUUID().slice(0, 8)}`;

  const adapter = selectIntegrationRuntimeAdapter();
  const adapterCtx = await adapter.prepare(runId);

  const host = new McpHost({
    onLog: (event) =>
      logger.info("connect-run host event", {
        source: event.source,
        level: event.level,
        data: event.data,
      }),
  });

  const clients: AppstrateMcpClient[] = [];
  const mitmListeners: MitmListenerHandle[] = [];
  let runCaCertHostPath: string | null = null;
  let runCaMinter: CertMinter | null = null;

  try {
    // Per-run CA — connect-login ALWAYS needs the MITM (the login secret is
    // substituted proxy-side; there is no plaintext-arg path), so unlike
    // `bootIntegrations` we let a CA failure throw rather than degrade.
    const ca = await prepareRunCa(runId, "afps-ca-connect-");
    runCaCertHostPath = ca.certHostPath;
    runCaMinter = ca.minter;

    // Hoist the single credentials source for this connect-run (mirrors
    // `bootIntegrations`). connect-login ALWAYS needs the MITM, so the source
    // is mandatory here — its initial payload is a placeholder session with an
    // empty value; the real session is what `runConnectLogin` captures via
    // `setSessionOutputs` on this same source.
    const source = createIntegrationCredentialsSource({
      integrationId: spec.integrationId,
      connectionId: undefined,
      platformApiUrl: bundleFetchOpts.platformApiUrl,
      runToken: bundleFetchOpts.runToken,
      initialPayload: await fetchInitialIntegrationCredentials(
        spec.integrationId,
        undefined,
        bundleFetchOpts,
      ),
    });

    // Same spawn→connect→register pipeline the agent-run path uses, but
    // `allowedTools: []` (connect-run never serves an agent) and `wantsMitm`
    // forced on.
    const { wrapped, mitmSource } = await startLocalIntegration({
      // connect-run never reaches an agent — the integration spawns only
      // long enough to mint a session, so workspace exposure is a
      // non-goal. Strip any `workspaceMount` the resolver attached so the
      // runtime adapter sees no opt-in: passing the mount + a null handle
      // would otherwise trip the adapter's "declared mount but no handle"
      // ERROR on every connect run for a workspace-opted-in local server.
      spec: spec.workspaceMount ? { ...spec, workspaceMount: undefined } : spec,
      runId,
      adapter,
      adapterCtx,
      bundleFetchOpts,
      source,
      ca,
      // Always pass null to keep the connect-run path workspace-free
      // regardless of the launching orchestrator's env.
      workspaceHandle: null,
      // connect-run always mounts the MITM listener (it provides egress too),
      // so the plain-egress fallback never applies here.
      wantsMitm: true,
      logLabel: "connect-run",
      journal: null,
      clients,
      mitmListeners,
    });
    const { allocatedNs } = await registerLocalIntegration(host, spec, wrapped, {
      allowedTools: [],
    });
    if (!mitmSource) {
      // Unreachable: wantsMitm=true + ca!=null always builds the source. Guard
      // narrows the type and fails loudly if that invariant ever breaks.
      throw new Error("runConnectOnce: MITM source was not created");
    }

    // Run the login tool ONCE and capture the bundle. The secret in
    // `cl.inputs` is substituted proxy-side by the MITM source.
    const bundle = await runConnectLogin({
      client: wrapped,
      namespace: allocatedNs,
      toolName: cl.toolName,
      ...(cl.produces ? { produces: cl.produces } : {}),
      inputs: cl.inputs,
      source: mitmSource,
      authKey: cl.authKey,
      authType: cl.authType,
      authorizedUris: cl.authorizedUris,
      deliveryHttp: cl.deliveryHttp,
      variables: cl.variables,
    });

    logger.info("connect-run captured session", {
      integrationId: spec.integrationId,
      authKey: cl.authKey,
      outputCount: Object.keys(bundle.outputs).length,
    });

    return bundle;
  } finally {
    await host.dispose().catch(() => {});
    for (const c of clients) {
      await c.close().catch(() => {});
    }
    try {
      await adapter.shutdown();
    } catch (err) {
      logger.warn("connect-run adapter shutdown failed", {
        adapter: adapter.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    for (const l of mitmListeners) {
      try {
        await l.close();
      } catch {
        // ignore — listener already torn down
      }
    }
    if (runCaMinter) await runCaMinter.dispose();
    if (runCaCertHostPath) {
      try {
        await rm(runCaCertHostPath, { force: true });
      } catch {
        // ignore — best-effort
      }
    }
  }
}
