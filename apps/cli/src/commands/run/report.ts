// SPDX-License-Identifier: Apache-2.0

/**
 * `appstrate run --report` wiring.
 *
 * Creates a run on the configured Appstrate instance via
 * `POST /api/runs/remote`, then returns an {@link HttpSink} the caller
 * composes with their console sink (`createConsoleSink`, `./sink.ts`) via
 * `CompositeSink`. Every event the
 * bundle emits is streamed back to the platform in real time (HMAC-signed
 * Standard Webhooks) and becomes visible in the dashboard with a
 * "Remote runner" badge.
 *
 * Three modes:
 *   - `auto` — on when a profile or API key is available, off otherwise
 *   - `true` — force on; fail if no profile or API key
 *   - `false` — always off, console-only
 *
 * Failure handling is separated from the sink itself:
 *   - `abort`   (default) — any step of the initial registration fails →
 *                           exit the run. The user asked to report; we
 *                           don't silently degrade.
 *   - `console`           — registration failure falls back to console-only
 *                           with a warning. Useful for CI that runs even
 *                           when telemetry is down.
 */

import { RUNNER_PROTOCOL_HEADER, RUNNER_PROTOCOL_VERSION } from "@appstrate/afps-runtime/events";
import { HttpSink, sameOriginRunUrl } from "@appstrate/afps-runtime/sinks";
import { UNAVAILABLE_INTEGRATION_REASONS, type Bundle } from "@appstrate/afps-runtime/bundle";
import { parseScopedName } from "@appstrate/core/naming";
import { providesWorkspace, type ConnectionOverrides } from "@appstrate/core/integration";
import { readIntegrationManifest, readIntegrationRefs } from "@appstrate/afps-runtime/resolvers";
import { instanceFetch } from "../../lib/instance-url.ts";
import { connectionRefusalLines, parseLaunchItems, type LaunchItem } from "./launch-warnings.ts";

export type ReportMode = "auto" | "true" | "false";
export type ReportFallback = "abort" | "console";

interface ReportOptions {
  mode: ReportMode;
  fallback: ReportFallback;
  /**
   * The caller's own input, not the resolved one: the instance puts it over the same stored values,
   * and refuses one it holds locked.
   */
  input: Record<string, unknown>;
  /** The text said to the agent, recorded on the run. */
  message?: string | undefined;
  /** Requested sink TTL in seconds. Clamped by the server. */
  ttlSeconds?: number;
  /** `--connection` picks, sent as the body's `connection_overrides`. */
  connectionOverrides?: ConnectionOverrides | undefined;
}

export interface ReportContext {
  /**
   * Logged-in instance credentials. From `resolveAuthContext` +
   * remote-resolver inputs — reused verbatim so the caller's existing
   * auth story (API key or JWT) carries over without a second login
   * prompt.
   */
  instance: string;
  bearerToken: string;
  spaceId: string;
  orgId: string | null;
}

export interface ReportSession {
  runId: string;
  httpSink: HttpSink;
  /**
   * Headers to attach to every credential-proxy call. `X-Run-Id` makes it a
   * call made for this run: it requires `credential-proxy:call` and reaches
   * the connections the run bound.
   */
  proxyHeaders: Record<string, string>;
  mcpUrl: string;
  heartbeatUrl: string;
  /**
   * Raw run secret. Required to sign heartbeat requests via the shared
   * `startSinkHeartbeat` helper. Also held inside `httpSink`, but not
   * exposed there on purpose — keeping the secret explicit at the
   * session boundary makes its use auditable.
   */
  runSecret: string;
  /** The registration's `warnings`: integrations the run starts without. */
  warnings: LaunchItem[];
}

/** User-provided execution-environment metadata attached to the run record. */
interface ReportContextSnapshot {
  os: string;
  cliVersion: string;
  bundle: { name: string; version: string };
}

const CONTEXT_SNAPSHOT_MAX_BYTES = 16 * 1024;

/**
 * Decide whether reporting is on, based on the explicit mode and the
 * presence of credentials. `auto` turns off silently when there is no
 * context; `true` turns off loudly.
 */
export function shouldReport(mode: ReportMode, ctx: ReportContext | null): boolean {
  if (mode === "false") return false;
  if (mode === "true") {
    if (!ctx) {
      throw new ReportConfigError(
        "--report=true requires an Appstrate profile or API key",
        "Run `appstrate login`, or set APPSTRATE_API_KEY + APPSTRATE_INSTANCE + APPSTRATE_SPACE_ID",
      );
    }
    return true;
  }
  // auto
  return ctx !== null;
}

/**
 * Discriminator for how to register a remote run:
 *   - `inline`   — ship the manifest+prompt verbatim (true ad-hoc agent,
 *                  or a runner whose package isn't in the catalog).
 *   - `registry` — declare the package by id and let the server load
 *                  its own copy. Deterministic attribution, no shadow
 *                  row, no "Inline" badge in the UI.
 */
export type ReportSource =
  | { kind: "inline"; bundle: Bundle }
  | {
      kind: "registry";
      bundle: Bundle;
      packageId: string;
      /** Lifecycle stage of the package the runner downloaded — wire field is `stage`. */
      stage: "draft" | "published";
      spec?: string | undefined;
      integrity?: string | undefined;
    };

/**
 * Register a remote run against the instance and return a configured
 * HttpSink. The caller composes it with its local console sink. On
 * registration failure, the caller's fallback policy decides whether
 * to abort the run or continue console-only (see {@link ReportOptions}).
 */
export async function startReportSession(
  reportSource: ReportSource,
  ctx: ReportContext,
  opts: ReportOptions,
  contextSnapshot: ReportContextSnapshot,
): Promise<ReportSession> {
  const url = `${ctx.instance.replace(/\/$/, "")}/api/runs/remote`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${ctx.bearerToken}`,
    // `/api/runs/*` is space-scoped; dashboard-user JWTs don't pin a space,
    // so the middleware requires `X-Space-Id` explicitly. Missing this
    // rejects every remote run with "Space context required".
    "X-Space-Id": ctx.spaceId,
    // The event protocol this CLI's runner speaks: the platform refuses the
    // launch when it expects another one (`runner_protocol_mismatch`).
    [RUNNER_PROTOCOL_HEADER]: RUNNER_PROTOCOL_VERSION,
  };
  if (ctx.orgId) headers["X-Org-Id"] = ctx.orgId;

  const sink = opts.ttlSeconds ? { sink: { ttl_seconds: opts.ttlSeconds } } : {};
  const baseBody = {
    spaceId: ctx.spaceId,
    input: opts.input,
    ...(opts.message !== undefined ? { message: { text: opts.message } } : {}),
    contextSnapshot: truncateSnapshot(contextSnapshot),
    ...sink,
    ...(opts.connectionOverrides ? { connection_overrides: opts.connectionOverrides } : {}),
  };

  let body: Record<string, unknown>;
  if (reportSource.kind === "registry") {
    body = {
      ...baseBody,
      source: {
        kind: "registry" as const,
        packageId: reportSource.packageId,
        stage: reportSource.stage,
        ...(reportSource.spec ? { spec: reportSource.spec } : {}),
        ...(reportSource.integrity ? { integrity: reportSource.integrity } : {}),
      },
    };
  } else {
    body = {
      ...baseBody,
      source: {
        kind: "inline" as const,
        manifest: extractBundleManifest(reportSource.bundle),
        prompt: extractBundlePrompt(reportSource.bundle),
      },
    };
  }

  const res = await instanceFetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => null);
    throw new ReportStartError(
      `POST /api/runs/remote failed with HTTP ${res.status}`,
      refusalSummary(text) ?? snippet(text) ?? "(no response body)",
    );
  }

  // Operation envelope: one-time sink credentials + the created run's `id`.
  const payload = (await res.json()) as {
    id: string;
    url: string;
    finalize_url: string;
    mcp_url: string;
    heartbeat_url: string;
    secret: string;
    expiresAt: string;
    warnings?: unknown;
  };

  let eventsUrl: string;
  let finalizeUrl: string;
  let mcpUrl: string;
  let heartbeatUrl: string;
  try {
    eventsUrl = sameOriginRunUrl(ctx.instance, payload.url, "events");
    finalizeUrl = sameOriginRunUrl(ctx.instance, payload.finalize_url, "finalize");
    mcpUrl = sameOriginRunUrl(ctx.instance, payload.mcp_url, "mcp");
    heartbeatUrl = sameOriginRunUrl(ctx.instance, payload.heartbeat_url, "heartbeat");
  } catch (err) {
    throw new ReportStartError(
      err instanceof Error ? err.message : "Invalid run service URL in registration response",
      `Check that the server's APP_URL and your CLI instance use the same scheme, hostname and port (${new URL(ctx.instance).origin}).`,
    );
  }
  const httpSink = new HttpSink({ url: eventsUrl, finalizeUrl, runSecret: payload.secret });

  return {
    runId: payload.id,
    httpSink,
    proxyHeaders: { "X-Run-Id": payload.id },
    mcpUrl,
    heartbeatUrl,
    runSecret: payload.secret,
    warnings: parseLaunchItems(payload.warnings),
  };
}

/** The warnings that are not about a connection, by the reason the platform's own run gives. */
const WARNING_REASONS: Record<string, keyof typeof UNAVAILABLE_INTEGRATION_REASONS | undefined> = {
  integration_not_active: "not_active",
  integration_transport_unsupported: "remote_source_invalid",
};

/**
 * Integrations the run is bound to none of, one per id, for "Unavailable Integrations", with the
 * reason worded as the platform's own prompt words it.
 */
export function unavailableIntegrations(
  warnings: readonly LaunchItem[],
): Array<{ id: string; reason: string }> {
  const byId = new Map<string, string>();
  for (const { field, code } of warnings) {
    if (!field?.startsWith("integrations.")) continue;
    const id = field.slice("integrations.".length);
    if (!byId.has(id)) {
      // The run binds `[]` whatever the cause; a code with no reason of its own reads as unbound.
      byId.set(id, UNAVAILABLE_INTEGRATION_REASONS[WARNING_REASONS[code] ?? "unbound"]);
    }
  }
  return [...byId].map(([id, reason]) => ({ id, reason }));
}

/**
 * How a run executed locally treats the bundle's integrations before any tool is wired.
 *
 * `served`: every integration that gives the run its workspace ({@link providesWorkspace}, e.g.
 * `@appstrate/sandbox`). The run already has Pi's own tools working on its temp workspace, under
 * their unprefixed names (`bash`, `read`, …), so the CLI serves such an integration itself: it is
 * listed in the catalog and never reported unavailable, whatever the platform bound.
 *
 * `unavailable`: the integrations the platform bound to none of ({@link unavailableIntegrations}),
 * minus the served ones.
 */
export function localRunIntegrations(
  bundle: Bundle,
  warnings: readonly LaunchItem[],
): { served: ReadonlySet<string>; unavailable: Array<{ id: string; reason: string }> } {
  const served = new Set(
    readIntegrationRefs(bundle)
      .filter((ref) => providesWorkspace(readIntegrationManifest(bundle, ref)))
      .map((ref) => ref.name),
  );
  return {
    served,
    unavailable: unavailableIntegrations(warnings).filter((entry) => !served.has(entry.id)),
  };
}

/** The bundle minus the root's `ids` integrations, whose proxy calls would be refused. */
export function withoutIntegrations(bundle: Bundle, ids: readonly string[]): Bundle {
  const root = bundle.packages.get(bundle.root);
  const manifest = root?.manifest as
    { dependencies?: { integrations?: Record<string, unknown> } } | undefined;
  const declared = manifest?.dependencies?.integrations;
  if (!root || !manifest || !declared || !ids.some((id) => id in declared)) return bundle;
  const integrations = Object.fromEntries(
    Object.entries(declared).filter(([id]) => !ids.includes(id)),
  );
  const packages = new Map(bundle.packages);
  packages.set(bundle.root, {
    ...root,
    manifest: { ...manifest, dependencies: { ...manifest.dependencies, integrations } },
  } as typeof root);
  return { ...bundle, packages };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class ReportConfigError extends Error {
  constructor(
    message: string,
    public readonly hint?: string,
  ) {
    super(message);
    this.name = "ReportConfigError";
  }
}

export class ReportStartError extends Error {
  constructor(
    message: string,
    public readonly responseSnippet: string,
  ) {
    super(`${message}\n    ${responseSnippet}`);
    this.name = "ReportStartError";
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function extractBundleManifest(bundle: Bundle): Record<string, unknown> {
  const root = bundle.packages.get(bundle.root);
  if (!root) {
    throw new ReportStartError(
      "Bundle has no root package",
      `bundle.root=${bundle.root} not found in bundle.packages`,
    );
  }
  const manifest = root.manifest as Record<string, unknown>;
  if (!manifest || typeof manifest !== "object") {
    throw new ReportStartError("Root package has no manifest", "");
  }
  return manifest;
}

function extractBundlePrompt(bundle: Bundle): string {
  const root = bundle.packages.get(bundle.root);
  const bytes = root?.files.get("prompt.md");
  if (!bytes) {
    throw new ReportStartError(
      "Root package has no prompt.md",
      "An agent bundle without a prompt cannot be executed remotely",
    );
  }
  return new TextDecoder().decode(bytes);
}

function truncateSnapshot(snap: ReportContextSnapshot): Record<string, unknown> {
  const obj: Record<string, unknown> = {
    os: snap.os,
    cliVersion: snap.cliVersion,
    bundle: snap.bundle,
  };
  const serialized = JSON.stringify(obj);
  if (serialized.length > CONTEXT_SNAPSHOT_MAX_BYTES) {
    // Defensive trim — the server rejects oversized snapshots, this
    // catches it locally with a cleaner error message.
    throw new ReportStartError(
      `contextSnapshot exceeds ${CONTEXT_SNAPSHOT_MAX_BYTES} bytes`,
      "Reduce the snapshot payload or disable --report",
    );
  }
  return obj;
}

/**
 * What a problem body says: a 409 `missing_integration_connection`, one item per line at the
 * snippet's indent; any other refusal, its detail and code.
 */
function refusalSummary(text: string | null): string | null {
  if (text === null) return null;
  try {
    const body = JSON.parse(text) as { detail?: unknown; code?: unknown } | null;
    const lines = connectionRefusalLines(body);
    if (lines) return lines.join("\n    ");
    if (typeof body?.detail !== "string") return null;
    return typeof body.code === "string" ? `${body.detail} (${body.code})` : body.detail;
  } catch {
    return null;
  }
}

function snippet(text: string | null): string | null {
  if (text === null) return null;
  return text.length > 512 ? `${text.slice(0, 512)}…` : text;
}

/**
 * Read the bundle's root package name + version. Unused today — exported
 * so the CLI surface can populate `ReportContextSnapshot.bundle` from a
 * single source.
 */
export function bundleIdentity(bundle: Bundle): { name: string; version: string } {
  const root = bundle.packages.get(bundle.root);
  const manifest = (root?.manifest ?? {}) as { name?: unknown; version?: unknown };
  const name = typeof manifest.name === "string" ? manifest.name : bundle.root;
  const version = typeof manifest.version === "string" ? manifest.version : "0.0.0";
  // Sanity-normalize — if the name is already a scoped identifier we
  // pass through; otherwise parsing returns null and we fall back to raw.
  parseScopedName(name);
  return { name, version };
}
