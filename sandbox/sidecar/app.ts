// SPDX-License-Identifier: Apache-2.0

import { timingSafeEqual } from "node:crypto";
import { Hono, type MiddlewareHandler } from "hono";
import { mountMcp } from "./mcp.ts";
import type { AppstrateToolDefinition } from "@appstrate/mcp-transport";
import {
  SIDECAR_AUTH_HEADER,
  SIDECAR_LONG_POLL_MAX_MS,
  type SidecarIntegrationsReport,
} from "@appstrate/core/sidecar-types";
import type { IntegrationReadiness } from "./integrations-readiness.ts";
import { hostnameOf, isControlHostAllowed } from "./control-host.ts";
import { mountWorkspaceGateway, type WorkspaceBackend } from "./workspace-gateway.ts";
import { readPositiveIntEnv, type SidecarConfig } from "./helpers.ts";
import {
  BlobStore,
  DEFAULT_INLINE_OUTPUT_TOKENS,
  DEFAULT_RUN_OUTPUT_BUDGET_TOKENS,
  TokenBudget,
  setLargeResultLogger,
} from "@appstrate/runner-pi/large-result";
import { logger } from "./logger.ts";

export type { SidecarConfig } from "./helpers.ts";

/**
 * The one route the token middleware below exempts. Kept as a constant so
 * the exemption is a single named fact rather than a string literal buried in a
 * conditional.
 */
const HEALTH_PATH = "/health";

/**
 * Constant-time check of an inbound {@link SIDECAR_AUTH_HEADER} against the
 * sidecar's configured token.
 *
 * Fails closed on BOTH halves: an absent header and an unconfigured sidecar are
 * each a refusal. A sidecar with no token cannot tell the platform apart from the
 * integration runners sharing its network, so "no token configured" is exactly
 * the state in which it must answer nobody.
 *
 * The length check short-circuits before `timingSafeEqual` (which throws on
 * mismatched lengths). That leaks the token's LENGTH, which is a fixed
 * property of how the platform mints it, not of its value.
 */
function isAuthorizedRequest(presented: string | undefined, expected: string | undefined): boolean {
  if (!expected || !presented) return false;
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * `Bun.serve` idle-timeout (seconds) applied to the sidecar's HTTP surface: a request silent past
 * it is closed. Bun's 10 s default would cut a `GET /integrations` long-poll or a slow workspace
 * transfer; 255 s is Bun's maximum. `/mcp` POSTs lift it for themselves (a tool call may stay
 * silent for as long as the run). Imported by `server.ts` for the Bun.serve config.
 */
export const SIDECAR_IDLE_TIMEOUT_SECONDS = 255;

/** At most one refusal line per this interval; the line carries how many refusals it held back. */
const REFUSAL_LOG_INTERVAL_MS = 60_000;

/**
 * The `Host` a sidecar app answers (`control-host.ts`): the DNS-rebinding defence covers the whole
 * port, `/health` included. Every sidecar HTTP app installs it first; `exempt` names the one path
 * that applies the predicate itself. Without a `Host` header (an in-process `app.request`), the
 * URL's host stands for it.
 */
export function controlHostMiddleware(
  runId: string | undefined,
  exempt?: string,
): MiddlewareHandler {
  return async (c, next) => {
    if (exempt !== undefined && c.req.path === exempt) return next();
    const host = c.req.header("host") ?? new URL(c.req.url).host;
    if (!isControlHostAllowed(hostnameOf(host), runId)) {
      return c.json({ error: "invalid_host", message: "this Host is not the sidecar's" }, 403);
    }
    await next();
  };
}

/**
 * The deny-by-default token gate: every path but `/health` needs {@link SIDECAR_AUTH_HEADER}
 * matching `expected` ({@link isAuthorizedRequest}). Every sidecar HTTP app installs it
 * before its first route, so a route added later is protected without anyone saying so. A runner
 * sharing the network can send refused requests in a loop: they are logged once per
 * {@link REFUSAL_LOG_INTERVAL_MS}, the next line counting the ones in between (`now`: tests).
 */
export function sidecarAuthMiddleware(
  expected: string | undefined,
  options: { now?: () => number } = {},
): MiddlewareHandler {
  const now = options.now ?? Date.now;
  let lastLogged = -Infinity;
  let suppressed = 0;
  return async (c, next) => {
    if (c.req.path === HEALTH_PATH) return next();
    if (!isAuthorizedRequest(c.req.header(SIDECAR_AUTH_HEADER), expected)) {
      // No hint about which half failed, and no `WWW-Authenticate` challenge:
      // the only legitimate caller minted the token and has nothing to negotiate.
      const at = now();
      if (at - lastLogged >= REFUSAL_LOG_INTERVAL_MS) {
        logger.warn("sidecar control surface: unauthenticated request refused", {
          path: c.req.path,
          method: c.req.method,
          ...(suppressed > 0 ? { suppressed } : {}),
        });
        lastLogged = at;
        suppressed = 0;
      } else {
        suppressed++;
      }
      return c.json({ error: "unauthorized" }, 401);
    }
    return next();
  };
}

/** `wait_ms` of a long-poll route: absent → 0, bounded by {@link SIDECAR_LONG_POLL_MAX_MS}. */
export function parseWaitMs(raw: string | undefined): number | null {
  if (raw === undefined || raw === "") return 0;
  if (!/^\d+$/.test(raw)) return null;
  return Math.min(Number(raw), SIDECAR_LONG_POLL_MAX_MS);
}

export interface AppDeps {
  config: SidecarConfig;
  /**
   * Run identifier of the run this sidecar serves. Scopes the MCP blob cache (a sidecar serves a
   * single run) and names the container `Host` the control port accepts. Absent in tests.
   */
  runId?: string;
  /**
   * Lazy provider for the MCP tool definitions `/mcp` serves. Called on every
   * `/mcp` request so integrations that finish booting after the
   * sidecar's HTTP listener comes up still appear on the next call.
   * The integration runtime wires `McpHost.buildTools` here.
   */
  mcpToolsProvider?: () => AppstrateToolDefinition[];
  /**
   * The run's blob store (`SidecarRuntimeDeps.blobStore`): `/mcp` serves its `resources/read`, so
   * a `resource_link` a runner's spilled result became resolves. Absent: no resources.
   */
  blobStore?: BlobStore;
  /** Sends the run's queued call journal and resolves once it has landed. Absent: no journal. */
  flushCallJournal?: () => Promise<void>;
  /**
   * The run's per-integration readiness (`GET /integrations`); `{ error }` when the specs could not
   * be read at all. Absent or returning `undefined`: no integration is declared.
   */
  integrationsReadiness?: () => IntegrationReadiness | { error: string } | undefined;
  /** The workspace gateway's backend; absent or `null` = the run has no workspace. */
  workspaceBackend?: WorkspaceBackend | null;
}

/**
 * The run's tool-output budget, built once and handed to `bootIntegrations`, which bounds every
 * runner's results with it. Its blob store also goes to `createApp`, whose `/mcp` reads back
 * what a result spilled.
 */
export interface SidecarRuntimeDeps {
  blobStore: BlobStore;
  tokenBudget: TokenBudget;
}

/**
 * Blob-store cap for production sidecars. MUST stay well below the
 * sidecar container's cgroup memory limit (SIDECAR_MEMORY_BYTES =
 * 256 MiB, `apps/api/src/services/orchestrator/constants.ts`): a cap at
 * or near the cgroup limit means the kernel OOM-killer fires before the
 * store's own guard, killing every integration mid-run. 128 MiB leaves
 * headroom for the Bun runtime, spawned-runner bookkeeping, and
 * in-flight request buffers. `BlobStore` takes no default for this
 * reason — the value is always a deliberate choice by the caller.
 */
const RUN_BLOB_STORE_MAX_BYTES = 128 * 1024 * 1024;

/**
 * Build the run-scoped runtime deps from {@link AppDeps}. Pure
 * construction (no I/O beyond reading env vars + one info log). Called
 * once in `server.ts`.
 */
export function buildSidecarRuntimeDeps(deps: AppDeps): SidecarRuntimeDeps {
  const blobStore = new BlobStore(deps.runId ?? "unknown", {
    maxTotalBytes: RUN_BLOB_STORE_MAX_BYTES,
  });
  setLargeResultLogger(logger);
  const inlineCapTokens = readPositiveIntEnv(
    "SIDECAR_INLINE_TOOL_OUTPUT_TOKENS",
    DEFAULT_INLINE_OUTPUT_TOKENS,
    { unit: "tokens" },
  );
  const runBudgetTokens = readPositiveIntEnv(
    "SIDECAR_RUN_TOOL_OUTPUT_BUDGET_TOKENS",
    DEFAULT_RUN_OUTPUT_BUDGET_TOKENS,
    { unit: "tokens" },
  );
  const tokenBudget = new TokenBudget({
    inlineCapTokens,
    runBudgetTokens,
    ...(deps.config.modelContextWindow !== undefined
      ? { contextWindowTokens: deps.config.modelContextWindow }
      : {}),
    ...(deps.config.modelMaxTokens !== undefined && deps.config.modelContextWindow !== undefined
      ? { reserveTokens: deps.config.modelMaxTokens }
      : {}),
  });
  logger.info("token-budget configured", {
    inlineCapTokens: tokenBudget.inlineCapTokens,
    runBudgetTokens: tokenBudget.runBudgetTokens,
    contextWindowTokens: tokenBudget.contextWindowTokens,
    reserveTokens: tokenBudget.reserveTokens,
  });
  return { blobStore, tokenBudget };
}

/**
 * Build the sidecar's HTTP surface (the control port; every route but `/health` behind the token):
 *
 *   - `GET  /health`           — liveness probe.
 *   - `GET  /integrations`     — per-integration readiness and tools (long-poll `wait_ms`).
 *   - `GET|PUT /workspace/*`   — the workspace gateway (`workspace-gateway.ts`).
 *   - `POST /calls/flush`      — sends the queued call journal before the platform finalizes.
 *   - `POST /mcp`              — the integrations' tools on MCP 2026-07-28 (`mountMcp`).
 */
export function createApp(deps: AppDeps): Hono {
  const { config } = deps;
  const app = new Hono();

  // The `Host` every route answers, checked before anything else. `/mcp` applies the same
  // predicate itself, answering in JSON-RPC.
  app.use("*", controlHostMiddleware(deps.runId, "/mcp"));

  // DENY BY DEFAULT, with `/health` as the single exemption: a route added to this app later is
  // protected without anyone remembering to say so. `/health` discloses one bit (the process
  // answers) and is what the platform polls before it holds a session.
  //
  // Registered BEFORE every route below (Hono runs middleware in registration order and only for
  // routes registered after it) and before the `mountMcp` call at the bottom, which is why `/mcp`
  // is covered too. Nothing runner-facing lives on this app: the per-connection egress / MITM
  // listeners and the DNS responder are their own listeners (`integration-egress-listener.ts`,
  // `integration-mitm-listener.ts`, `integration-dns-responder.ts`).
  app.use("*", sidecarAuthMiddleware(config.sidecarAuthToken));

  app.get("/health", (c) => c.json({ status: "ok" }));

  // Per-integration readiness for the platform's hosted loop: each spec `starting`, `ready` with
  // the tools it exposes and their fingerprints, or `failed`. `wait_ms` holds the answer until no
  // spec is starting (bounded); one spec failing never hides another's state.
  app.get("/integrations", async (c) => {
    const waitMs = parseWaitMs(c.req.query("wait_ms"));
    if (waitMs === null) {
      return c.json({ error: "invalid_query", message: "wait_ms must be a whole number" }, 400);
    }
    const readiness = deps.integrationsReadiness?.();
    if (readiness === undefined)
      return c.json({ integrations: [] } satisfies SidecarIntegrationsReport);
    if ("error" in readiness)
      return c.json({ error: "boot_failed", message: readiness.error }, 503);
    await readiness.settled(waitMs, c.req.raw.signal);
    return c.json(readiness.report());
  });

  // The workspace gateway (`/workspace/file`, `/workspace/list`).
  mountWorkspaceGateway(app, deps.workspaceBackend ?? null);

  // The platform takes the journal only while the run is `running`: what is queued must land first.
  app.post("/calls/flush", async (c) => {
    await deps.flushCallJournal?.();
    return c.body(null, 204);
  });

  // The integrations' tools: every tool the McpHost aggregates from the run's local runners.
  mountMcp(app, {
    ...(deps.blobStore ? { blobStore: deps.blobStore } : {}),
    ...(deps.mcpToolsProvider ? { toolsProvider: deps.mcpToolsProvider } : {}),
    ...(deps.runId ? { runId: deps.runId } : {}),
  });

  return app;
}
