// SPDX-License-Identifier: Apache-2.0

/**
 * Sidecar-side integration bootstrap.
 *
 * Reads the `INTEGRATIONS_TO_SPAWN_JSON` env var of the sandbox's launch
 * spec, fetches each integration's bundle bytes from the platform's internal
 * bundle route, materialises them on local fs, spawns the declared
 * MCP subprocess through the selected {@link IntegrationRuntimeAdapter}
 * (a container under the docker backend, a subprocess in the Firecracker
 * guest), and aggregates their tools on a shared {@link McpHost}.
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

import { compileRunnerEgressPolicy } from "./ssrf.ts";
import { unzipBounded } from "@appstrate/core/zip";
import { mapWithConcurrency } from "@appstrate/core/map-with-concurrency";
import { findCause } from "@appstrate/core/error-cause";

import {
  connectMcpClient,
  isAnsweredCallError,
  isRequestTimeout,
  type AppstrateMcpClient,
  type AppstrateToolDefinition,
} from "@appstrate/mcp-transport";
import { planCaBundle, type CaBundle } from "@appstrate/connect/proxy-ca-planner";
import { unresolvedPlaceholders } from "@appstrate/afps-runtime/resolvers";
import {
  integrationSpawnSpecSchema,
  integrationSpawnSpecsSchema,
  type IntegrationSpawnSpec,
  type SidecarRunnerResources,
  type UnavailableTool,
} from "@appstrate/core/sidecar-types";
import type { ToolOutputBudgetDeps } from "@appstrate/runner-pi/large-result";
import { SidecarEnvError } from "./env.ts";

import type { CredentialBundle } from "@appstrate/connect/connect";

import { McpHost, type McpHostRegistration } from "./mcp-host.ts";
import type { IntegrationReadiness } from "./integrations-readiness.ts";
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
import { createForwardProxy } from "./forward-proxy.ts";
import {
  createIntegrationCredentialsSource,
  fetchInitialIntegrationCredentials,
  isCredentialRejectedResult,
  postIntegrationCredentialsRefresh,
  type IntegrationCredentialsSource,
} from "./integration-credentials-source.ts";
import { connectionCallJournal, type CallJournal, type CallReporter } from "./call-reporter.ts";
import { runConnectLogin } from "./connect-login.ts";
import {
  makeBundleEntryExecutable,
  selectIntegrationRuntimeAdapter,
  type IntegrationRuntimeAdapter,
  type RuntimeAdapterRunContext,
  type RuntimeEgressContext,
} from "./integration-runtime-adapter.ts";
import { scrubSecretMaterial, truncateForScrub } from "@appstrate/mcp-transport";
// Side-effect imports — each adapter module registers itself on load.
// New adapters plug in with one more import here.
import "./integration-runtime-adapter-docker.ts";
import "./integration-runtime-adapter-process.ts";

/**
 * Re-export the canonical spawn-spec type from `@appstrate/core/sidecar-types`
 * so adapter modules can import it from the same file that owns the rest of
 * the sidecar boot surface.
 */
export type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";

import type { WorkspaceHandle } from "@appstrate/core/platform-types";
import type { UpstreamProxy } from "@appstrate/afps-shared/upstream-proxy";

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

/**
 * Decode the workspace handle from the sandbox backend's
 * `WORKSPACE_HANDLE_JSON` env var. Returns `null` when the var is
 * absent or malformed — the sidecar then degrades to no-workspace
 * (any opt-in local server runs without workspace access, logged as a
 * warning at spawn time). Strict shape validation: a foreign-shaped
 * JSON triggers a one-time warn but doesn't abort boot.
 */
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
   * surface: every local runner's tools.
   */
  tools: AppstrateToolDefinition[];
  /** One entry per connection that booted; the label tells apart those of one integration. */
  spawned: Array<{
    integrationId: string;
    namespace: string;
    connectionLabel?: string;
    toolCount: number;
    /** Selected tools this connection does not expose, with the reason. */
    unavailableTools?: UnavailableTool[];
  }>;
  /** One entry per connection that did not: it failed to start, or exposes no callable tool. */
  failed: Array<{ integrationId: string; connectionLabel?: string; error: string }>;
  /** Idempotent teardown — closes every upstream MCP client + runtime adapter. */
  shutdown: () => Promise<void>;
}

function connectionLabelOf(spec: IntegrationSpawnSpec): { connectionLabel?: string } {
  return spec.connection ? { connectionLabel: spec.connection.label } : {};
}

class IntegrationSpecsError extends SidecarEnvError {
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

/** A refused connect spec names a contract field, never input values or dynamic map keys. */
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
 * P2 — mint a `connect.tool` + `runAt: "run-start"` session at boot.
 *
 * Called after the integration's MCP client connected, its MITM source was
 * created, and `host.register(...)` ran. Drives `runConnectLogin` against the
 * integration's `login` tool with the decrypted login secret substituted
 * proxy-side. On success, the source now injects the captured session header
 * for the rest of the run.
 *
 * Throws when `spec.connectLogin` is set but no MITM source exists (the spec
 * does not carry `httpDelivery`) or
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
      "connect-login requires the integration's MITM credentials source, but its spec delivers no credential over http",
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
 * ferry it into each runner's trust store; the private key is staged on disk
 * (mode 0600) by the minter alone, until its `dispose()`.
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
 * `bootIntegrations` fails every integration that needs the CA, `runConnectOnce`
 * lets the throw abort the connect.
 */
async function prepareRunCa(runId: string, dirPrefix: string): Promise<RunCaMaterials> {
  const bundle = await planCaBundle({
    runId,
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
 * MCP SDK default applies. Third-party servers that do a cold OAuth refresh
 * on their first tool call can legitimately need more. The key is in
 * `SIDECAR_OPERATOR_ENV_KEYS`, so the platform forwards it into the sidecar.
 */
export function toolTimeoutMsFromEnv(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env.APPSTRATE_MCP_TOOL_TIMEOUT_MS;
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}

/**
 * The SINGLE spawn→connect pipeline for a local (node|python|binary)
 * integration MCP server, followed by {@link registerLocalIntegration}. Used
 * identically by the agent-run path ({@link bootIntegrations}) and the
 * ephemeral connect-run ({@link runConnectOnce}); they diverge only in what
 * they do AFTER (keep the session alive for the agent vs. run the login tool
 * once + tear down).
 *
 * Steps: the runner's own listener (MITM when `mitm` is set) → fetch + extract
 * the bundle → `adapter.spawn` → open the MCP client with a 30s connect race.
 * It touches no {@link McpHost}, so several connections can run it at once;
 * registration is the caller's ordered step.
 *
 * Resources are pushed onto the caller-owned `clients` / `mitmListeners`
 * collectors AS they are created, so a throw mid-pipeline still lets the
 * caller's teardown reclaim a half-built listener/client (no leak on error).
 */
async function startLocalIntegration(params: {
  spec: IntegrationSpawnSpec;
  runId: string;
  adapter: IntegrationRuntimeAdapter;
  adapterCtx: RuntimeAdapterRunContext;
  bundleFetchOpts: BundleFetchOptions;
  /**
   * What the MITM listener fronting this integration needs: the run CA, and the
   * connection's single credentials source, which the connect-login hook shares.
   * `null` only when nothing is delivered over http: a caller that cannot build
   * it must fail the integration, since any other listener would let the runner's
   * requests out without their credential.
   */
  mitm: { ca: RunCaMaterials; source: IntegrationCredentialsSource } | null;
  /**
   * Per-run shared workspace handle decoded from the sidecar's
   * `WORKSPACE_HANDLE_JSON` env var (set by the sandbox backend).
   * Passed verbatim to `adapter.spawn`; the adapter wires it into the
   * runner only when the spec's `workspaceMount` is also set (opt-in
   * by the integration's `_meta["dev.appstrate/workspace"]`).
   */
  workspaceHandle: WorkspaceHandle | null;
  /** The run size, which the adapter gives the `sized` runner only. */
  resources?: SidecarRunnerResources;
  /** The instance's `PROXY_URL`, which a `network: "proxy"` runner's forward proxy chains to. */
  upstreamProxy?: UpstreamProxy | null;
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
  const { spec, runId, adapter, adapterCtx, bundleFetchOpts, mitm, logLabel } = params;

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
  if (mitm) {
    const listener = createIntegrationMitmListener({
      minter: mitm.ca.minter,
      credentials: mitm.source,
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
    const port = listener.address().port;
    egressCtx = {
      proxyUrl: adapterCtx.proxyUrlFor(port),
      caCertHostPath: mitm.ca.certHostPath,
      policy,
    };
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
  } else if (spec.network === "proxy") {
    // A runner the platform lets out (`network: "proxy"`, system packages only) gets a forward
    // proxy of its own: any public destination, every internal address refused (private and
    // link-local ranges, metadata, this sidecar's listeners, the platform API too). Direct, it
    // resolves names and pins them against rebinding; chained to the instance's upstream proxy
    // (`PROXY_URL`), that proxy resolves them.
    // It admits this runner and nobody else, and its port is never published.
    const forward = createForwardProxy({
      upstreamProxy: params.upstreamProxy ?? null,
      // Destinations logged too: the inventory of what the sandbox reaches.
      onEvent: (event) =>
        (event.reason ? logger.warn : logger.info).call(logger, "forward proxy event", {
          integrationId: spec.integrationId,
          ...event,
        }),
      listenPort: 0,
      listenHost: adapterCtx.listenerBindHost,
      ...(bundleFetchOpts.resolveHostFn ? { resolveHostFn: bundleFetchOpts.resolveHostFn } : {}),
      isPeerAllowed,
    });
    await forward.ready;
    params.mitmListeners.push({
      ready: forward.ready,
      address: () => forward.address(),
      proxyUrl: () => `http://${forward.address().host}:${forward.address().port}`,
      close: () => new Promise<void>((resolve) => forward.server.close(() => resolve())),
    });
    const port = forward.address().port;
    egressCtx = { proxyUrl: adapterCtx.proxyUrlFor(port), caCertHostPath: null, policy };
    logger.info(`${logLabel} forward proxy ready`, {
      integrationId: spec.integrationId,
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
    ...(params.resources ? { resources: params.resources } : {}),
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
  // MCP Roots (static: the run's one workspace volume is never remounted): a Roots-aware server
  // bounds its filesystem operations to the shared root instead of trusting its CWD.
  const roots =
    spec.workspaceMount && params.workspaceHandle
      ? [
          {
            uri: `file://${spec.workspaceMount.mount}`,
            name: "workspace",
            _meta: { "dev.appstrate/workspace": { access: spec.workspaceMount.access } },
          },
        ]
      : undefined;
  // The connect closes the transport on failure, reclaiming the just-spawned runtime.
  const connecting = connectMcpClient(spawnedIntegration.transport, {
    clientInfo: { name: "appstrate-sidecar-integration-host", version: "0.1.0" },
    signal: AbortSignal.timeout(30_000),
    defaultTimeoutMs: toolTimeoutMsFromEnv(),
    ...(roots ? { roots } : {}),
  });
  const base = await connecting.catch((err: unknown) => {
    throw isRequestTimeout(err) ? new Error("MCP connect timeout (30s)", { cause: err }) : err;
  });
  const connectMs = performance.now() - connectStart;
  // A MITM-delivered runner's upstream requests are journaled by the listener, one row each; any
  // other runner's are invisible to the sidecar, so each `tools/call` it answers is one row.
  const journaled = params.journal && !mitm ? journalToolCalls(base, params.journal) : base;
  const wrapped = params.onCredentialRejected
    ? reportCredentialRejections(journaled, params.onCredentialRejected)
    : journaled;
  params.clients.push(wrapped);

  return {
    wrapped,
    mitmSource: mitm?.source ?? null,
    spawnMs,
    connectMs,
    ...(spawnedIntegration.diagnosticId ? { diagnosticId: spawnedIntegration.diagnosticId } : {}),
  };
}

/**
 * Register a started local integration's client on the host. Returns the
 * namespace the host actually allocated (may be a disambiguated suffix), the
 * number of tools the registration added, and the host's registration.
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
    /** `IntegrationSpawnSpec.blockedTools`: names the space or the organization blocks. */
    blockedTools?: readonly string[];
    /**
     * `IntegrationSpawnSpec.approvedToolFingerprints`: a gated tool is offered only when its
     * listed definition hashes to one the organization approved.
     */
    approvedToolFingerprints?: Readonly<Record<string, readonly string[]>>;
  },
): Promise<{ allocatedNs: string; toolCount: number; registration: McpHostRegistration }> {
  const sizeBefore = host.routeCount();
  const registration = await host.register({
    integrationId: spec.integrationId,
    namespace: spec.namespace,
    client: wrapped,
    connection: spec.connection,
    ...(filters.allowedTools !== undefined ? { allowedTools: filters.allowedTools } : {}),
    ...((filters.hiddenTools?.length ?? 0) > 0 ? { hiddenTools: filters.hiddenTools } : {}),
    blockedTools: filters.blockedTools,
    approvedToolFingerprints: filters.approvedToolFingerprints,
  });
  return {
    allocatedNs: registration.namespace,
    toolCount: host.routeCount() - sizeBefore,
    registration,
  };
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
 * not see: `host` NULL, method `POST`, and `200` for any answer of the server, as the platform's MCP
 * operation rows record the exchange (`mcp-over-proxy.ts`); a tool or JSON-RPC error is the tool's.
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
      const record = (outcome: string, toolError: boolean | null) =>
        journal({
          method: "POST",
          host: null,
          outcome,
          durationMs: performance.now() - started,
          startedAtMs,
          credential: null,
          tool: { name: args.name, error: toolError },
        });
      try {
        const result = await client.callTool(args, options);
        record("200", result.isError === true);
        return result;
      } catch (err) {
        if (isAnsweredCallError(err)) record("200", true);
        else record(unansweredCallOutcome(err), null);
        throw err;
      }
    },
  };
}

function unansweredCallOutcome(err: unknown): string {
  return isRequestTimeout(err) || findCause(err, (e) => e.name === "TimeoutError") !== undefined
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
 * Refuse a spec this sidecar does not serve, for that integration alone: it runs local MCP
 * servers and nothing else. The platform serves a remote server, a serverless (`none`)
 * integration and every `api_call` itself (`apps/api/src/services/run-loop/tool-sources/`), and
 * starts a sandbox with its local specs only, `apiCalls` stripped (`run-loop/sandbox-session.ts`);
 * a connect login is local by construction (`connect/connect-run-launcher.ts`).
 */
function assertServedSpec(spec: IntegrationSpawnSpec): void {
  if (spec.sourceKind !== "local") {
    throw new Error(
      `integration ${spec.integrationId}: a "${spec.sourceKind}" source is served by the platform, never by the sidecar, which runs local MCP servers only`,
    );
  }
  if (!spec.manifest.server) {
    throw new Error(
      `integration ${spec.integrationId}: the local spec has no manifest.server to spawn`,
    );
  }
  if (spec.apiCalls !== undefined) {
    throw new Error(
      `integration ${spec.integrationId}: the spec carries apiCalls; api_call is served by the platform, never by the sidecar`,
    );
  }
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
  return `0 tools registered — nothing callable. Check ${key} (it must list at least one tool this integration advertises).`;
}

/**
 * Boot contract: a declared integration that exposes no callable tool did not
 * launch as declared, so it fails the run.
 *
 * The contract behind `INTEGRATIONS_TO_SPAWN_JSON` is "declared ⇒ callable" —
 * the agent's prompt was written against that surface.
 *
 * Throwing routes the spec through the per-spec catch in
 * {@link bootIntegrations}, which records it in `failed[]` — the SAME abort
 * path a spawn/connect failure takes. No second failure mechanism.
 *
 * `unavailable` is the exception: a surface emptied because each selected tool is unavailable
 * (any {@link UnavailableTool} reason) is a degraded run, reported as such, not a misconfigured
 * one — the run goes on without this integration's tools.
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
 * How many connections prepare at once during boot. Bounded because each local
 * runner in flight is a `docker` CLI child process inside the sidecar's own
 * cgroup (`SIDECAR_MEMORY_BYTES`, `SIDECAR_NANO_CPUS`), and every connection
 * draws on the run token's shared `/internal/*` rate limit.
 */
const INTEGRATION_BOOT_CONCURRENCY = 8;

/** What a connection's preparation left for its registration to pick up. */
type PreparedConnection = {
  /** Runner stderr captured so far; the runner keeps appending to it. */
  stderrTail: string[];
  prepareMs: number;
} & ({ ok: false; error: unknown } | { ok: true; started: StartedLocalIntegration });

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
    /** Settled per spec as each one's boot ends (`GET /integrations`). */
    readiness?: IntegrationReadiness;
    /** The specs' namespaces are the platform's slots (see `McpHostOptions.givenNamespaces`). */
    givenNamespaces?: boolean;
    /** The run size, given to the runner of the spec marked `sized` and to no other. */
    runnerResources?: SidecarRunnerResources;
    /** The instance's `PROXY_URL`, which a `network: "proxy"` runner's forward proxy chains to. */
    upstreamProxy?: UpstreamProxy | null;
  },
  /**
   * The run's token budget and blob store, which bound every runner's tool results. Built once
   * per run by `server.ts`; its blob store also backs `/mcp`'s `resources/read` (`createApp`).
   * Absent (tests): results pass unbounded.
   */
  outputBudget?: ToolOutputBudgetDeps,
  /** Called once the adapter is prepared, before any runner spawns. */
  onAdapterPrepared?: (adapter: IntegrationRuntimeAdapter) => void,
): Promise<BootIntegrationsResult> {
  // The run's size is the machine of one runner: a plan sizing two cannot be honoured.
  const sized = specs.filter((spec) => spec.sized).map((spec) => spec.integrationId);
  if (sized.length > 1) {
    throw new Error(
      `boot plan marks ${sized.length} specs sized (${sized.join(", ")}): the run's size goes to one runner`,
    );
  }
  const host = new McpHost({
    onLog: ({ source, level, data }) => logger[level]("integration host event", { source, data }),
    ...(outputBudget ? { outputBudget } : {}),
    ...(bundleFetchOpts.givenNamespaces ? { givenNamespaces: true } : {}),
  });
  const { readiness } = bundleFetchOpts;
  const spawned: BootIntegrationsResult["spawned"] = [];
  const failed: BootIntegrationsResult["failed"] = [];
  const clients: AppstrateMcpClient[] = [];
  const mitmListeners: MitmListenerHandle[] = [];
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

  // RUN_ID labels docker runner containers for the orphan reaper. NEVER derive it from
  // RUN_TOKEN: labels are readable by anyone who can reach the daemon.
  const runId = bundleFetchOpts.runId ?? `nosrunid-${randomUUID().slice(0, 8)}`;

  // Pick the runtime backend from `INTEGRATION_RUNTIME_ADAPTER`, pinned by the
  // sandbox backend — no probing. The selection logic is in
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
  // with `adapter.prepare` instead of serializing after it — the boot
  // waits on the slower of the two, not their sum. The
  // result is awaited right after the adapter phase.
  const mitmIntegrationCount = specs.filter((s) => s.httpDelivery).length;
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
  // shared by every runner whose integration declared
  // `_meta["dev.appstrate/workspace"]`.
  const workspaceHandle = decodeWorkspaceHandle();
  logger.info("integration runtime selected", {
    adapter: adapter.id,
    listenerBindHost: adapterCtx.listenerBindHost,
    integrations: specs.length,
    prepareMs: Math.round(adapterPrepareMs),
  });

  // ─── MITM bring-up (run-CA + cert minter) ───
  // The CA was minted once per run (kicked off above, concurrent with the
  // adapter phase), regardless of how many integrations need it.
  // Per-connection listeners share the same minter (lazily creates leaf
  // certs per upstream SNI host). The CA cert PEM lands on local fs so
  // the adapter can ferry it into each runner's trust store.
  let runCa: RunCaMaterials | null = null;
  let runCaError = "";
  if (runCaPromise) {
    try {
      runCa = await runCaPromise;
      logger.info("integration MITM CA minted", {
        runId,
        integrations: mitmIntegrationCount,
        caCertPath: runCa.certHostPath,
        notAfter: runCa.bundle.notAfter,
        durationMs: Math.round(performance.now() - caStart),
      });
    } catch (err) {
      // Without the CA no credential can be injected: `prepareConnection` fails every
      // integration that needs one with this error (typically openssl missing from the image).
      //
      // Scrubbed for the same reason the per-spec catch below is: this message
      // is not all sidecar-authored — openssl's workdir errors quote the path
      // they were handed — and it lands in every MITM integration's `failed` error on
      // `GET /integrations`, which the platform relays into the run's log.
      runCaError = scrubSecretMaterial(err instanceof Error ? err.message : String(err));
      logger.warn("integration MITM CA bring-up failed; HTTP-delivery integrations will fail", {
        runId,
        error: runCaError,
      });
    }
  }

  // ─── Per-connection boot, in two phases ───
  // PREPARE is the slow, independent part of a connection: its credentials
  // fetch, then the local runner's spawn + connect.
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
      assertServedSpec(spec);
      // Absent for an unauthenticated integration (AFPS §7.2): no source, nothing injected.
      const connection = spec.connection;
      // ─── ONE shared credentials source per bound connection ───
      // The Source/Sink model (see integration-credentials-source.ts header):
      // a single source feeds every consumer of this connection's credentials
      // — the MITM listener and the connect-login hook. Sharing it is what keeps
      // the refresh dedup / cooldown / re-login handler coherent across sinks.
      // Created (and its initial credentials fetched) exactly once here.
      let mitm: Parameters<typeof startLocalIntegration>[0]["mitm"] = null;
      if (spec.httpDelivery) {
        if (!connection) {
          throw new Error("agent-run spawn spec delivers a credential but binds no connection");
        }
        // Never started behind another listener: its requests would leave without the credential.
        if (!runCa) {
          throw new Error(
            `the run's certificate authority could not be created, so this integration's credential cannot be injected: ${runCaError}`,
          );
        }
        const source = createIntegrationCredentialsSource({
          integrationId: spec.integrationId,
          connectionId: connection.id,
          platformApiUrl: bundleFetchOpts.platformApiUrl,
          runToken: bundleFetchOpts.runToken,
          initialPayload: await fetchInitialIntegrationCredentials(
            spec.integrationId,
            connection.id,
            bundleFetchOpts,
          ),
        });
        mitm = { ca: runCa, source };
      }
      const source = mitm?.source ?? null;

      // ─── SINGLE spawn→connect pipeline (shared with connect-run) ──────────
      // `mitmSource` is returned so the connect-login hook (run-start
      // acquisition, below) drives `setSessionOutputs` on the same source the
      // MITM listener reads from. A runner nothing is injected for, but which
      // declares an outbound surface (`spec.egress`), gets a plain CONNECT
      // egress listener instead.
      const started = await startLocalIntegration({
        spec,
        runId,
        adapter,
        adapterCtx,
        bundleFetchOpts,
        mitm,
        workspaceHandle,
        ...(bundleFetchOpts.runnerResources ? { resources: bundleFetchOpts.runnerResources } : {}),
        ...(bundleFetchOpts.upstreamProxy ? { upstreamProxy: bundleFetchOpts.upstreamProxy } : {}),
        logLabel: "integration",
        onCredentialRejected: () =>
          reportRejectedCredential(spec, bundleFetchOpts, source?.snapshot().credentialRevision),
        journal: journalOf(spec, source),
        clients,
        mitmListeners,
        stderrTail,
      });
      return settle({ ok: true as const, started });
    } catch (error) {
      return settle({ ok: false as const, error });
    }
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
      const { wrapped: runnerClient, mitmSource, diagnosticId, spawnMs, connectMs } = prep.started;
      const {
        allocatedNs,
        toolCount: added,
        registration,
      } = await registerLocalIntegration(
        host,
        spec,
        // The login itself (below) keeps the unwrapped client: it passes no arguments.
        spec.connectLogin
          ? refuseLoginPlaceholders(runnerClient, Object.keys(spec.connectLogin.inputs))
          : runnerClient,
        {
          allowedTools: spec.toolAllowlist,
          // R8a — propagate `hidden_tools` so the host filters them out at
          // runtime, regardless of whether install-time validation removed them.
          hiddenTools: spec.hiddenTools,
          blockedTools: spec.blockedTools,
          approvedToolFingerprints: spec.approvedToolFingerprints,
        },
      );
      const { unavailable, listed: localListed } = registration;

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

      assertIntegrationExposesTools(spec, added, unavailable);
      readiness?.ready(
        index,
        allocatedNs,
        host.exposedTools(allocatedNs),
        localListed,
        unavailable,
      );
      spawned.push({
        integrationId: spec.integrationId,
        namespace: allocatedNs,
        ...connectionLabelOf(spec),
        toolCount: added,
        ...(unavailable.length > 0 ? { unavailableTools: unavailable } : {}),
      });
      logger.info("integration registered", {
        integrationId: spec.integrationId,
        ...connectionLabelOf(spec),
        namespace: spec.namespace,
        adapter: adapter.id,
        ...(diagnosticId ? { diagnosticId } : {}),
        toolCount: added,
        spawnMs: Math.round(spawnMs),
        connectMs: Math.round(connectMs),
        durationMs: elapsedMs(),
      });
    } catch (err) {
      // Scrub the failure message itself, not just the stderr tail appended
      // below. `msg` is third-party text on several paths — a `connect.tool`
      // login tool's own error prose (`parseLoginToolResult` surfaces it
      // verbatim), a `docker`/runner diagnostic that quotes back what it was
      // given, a platform error `detail`. All of it lands in `failed[].error`,
      // served on `GET /integrations`, which the platform relays into the run's
      // org-visible log and to the model.
      const msg = scrubSecretMaterial(err instanceof Error ? err.message : String(err));
      // Append the runner's stderr tail so the failure report carries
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
      readiness?.failed(index, msg + stderrSuffix);
      logger.warn("integration spawn failed", {
        integrationId: spec.integrationId,
        ...connectionLabelOf(spec),
        error: msg,
        durationMs: elapsedMs(),
        ...(stderrTail.length > 0 ? { stderrTail } : {}),
      });
    }
  }

  const tools = host.buildTools();
  readiness?.finalize(tools);
  return {
    host,
    tools,
    spawned,
    failed,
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
 * binding drives in connect mode (see `sandbox/sidecar/server.ts`). It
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
 * The bundle's `outputs` are never logged — the caller seals them for
 * `GET /connect/result` only.
 */
export async function runConnectOnce(
  spec: IntegrationSpawnSpec,
  bundleFetchOpts: BundleFetchOptions,
): Promise<CredentialBundle> {
  const cl = spec.connectLogin;
  if (!cl) {
    throw new Error("runConnectOnce: spec has no connectLogin block");
  }
  assertServedSpec(spec);

  const runId = bundleFetchOpts.runId ?? `nosrunid-${randomUUID().slice(0, 8)}`;

  const adapter = selectIntegrationRuntimeAdapter();
  const adapterCtx = await adapter.prepare(runId);

  const host = new McpHost({
    onLog: ({ source, level, data }) => logger[level]("connect-run host event", { source, data }),
  });

  const clients: AppstrateMcpClient[] = [];
  const mitmListeners: MitmListenerHandle[] = [];
  let runCaCertHostPath: string | null = null;
  let runCaMinter: CertMinter | null = null;

  try {
    // Per-run CA — connect-login ALWAYS needs the MITM (the login secret is
    // substituted proxy-side; there is no plaintext-arg path), so unlike
    // `bootIntegrations` we let a CA failure abort the whole call.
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
    // `allowedTools: []` (connect-run never serves an agent) and always with a
    // MITM.
    const { wrapped } = await startLocalIntegration({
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
      mitm: { ca, source },
      // Always pass null to keep the connect-run path workspace-free
      // regardless of the sandbox backend's env.
      workspaceHandle: null,
      // connect-run always mounts the MITM listener (it provides egress too),
      // so the plain-egress fallback never applies here.
      logLabel: "connect-run",
      journal: null,
      clients,
      mitmListeners,
    });
    const { allocatedNs } = await registerLocalIntegration(host, spec, wrapped, {
      allowedTools: [],
    });

    // Run the login tool ONCE and capture the bundle. The secret in
    // `cl.inputs` is substituted proxy-side by the MITM source.
    const bundle = await runConnectLogin({
      client: wrapped,
      namespace: allocatedNs,
      toolName: cl.toolName,
      ...(cl.produces ? { produces: cl.produces } : {}),
      inputs: cl.inputs,
      source,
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
