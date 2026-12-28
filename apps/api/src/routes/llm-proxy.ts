// SPDX-License-Identifier: Apache-2.0

/**
 * `/api/llm-proxy/<api>/*` — server-side LLM model injection for
 * remote-backed AFPS runs.
 *
 * One route per protocol family. Each shape's path mirrors the upstream
 * SDK's own convention, so a stored `baseUrl` produces the same final URL
 * whether pi-ai calls the upstream directly or via this proxy:
 *
 *   - `openai-completions`   → `/v1/chat/completions`
 *   - `openai-responses`     → `/v1/responses`
 *   - `anthropic-messages`   → `/v1/messages`
 *   - `mistral-conversations` → `/v1/chat/completions`
 *   - `google-generative-ai` → `/{preset}/v1beta/models/{model}:streamGenerateContent`
 *
 * Those paths are NOT written here. They come from `LLM_PROXY_ROUTES`
 * (`@appstrate/runner-pi`), the one table that also builds the base URL chat
 * and the CLI point their vendor clients at — the three used to spell the
 * convention out separately and drift silently. Adding a family is a table row
 * plus an adapter in the `ADAPTERS` map (`services/llm-proxy/call.ts`); the mount
 * loop needs no edit, and no route is hand-mounted beside it.
 *
 * Subscription shapes are NOT served here:
 *   - OAuth-subscription models (`claude-code`, `codex`) never flow through this
 *     proxy. The loop of a run or of a conversation's message, hosted by the
 *     platform, reads its token and calls the provider itself: `pi-ai` emits the
 *     provider's own subscription request shape — the platform forges nothing. See
 *     docs/architecture/SUBSCRIPTION_COMPLIANCE.md.
 *   - The generic gateway (`proxyLlmCall`) therefore refuses an
 *     OAuth-subscription model with `LlmProxyUnsupportedSubscriptionError`.
 *     Connect an API-key provider to use this proxy.
 *
 * Security:
 *   - Bearer auth only — API keys with `llm-proxy:call` (headless) OR
 *     OIDC-issued JWTs (interactive CLI `oauth2-instance`, dashboard
 *     `oauth2-dashboard`). Cookie sessions refused.
 *   - Per-call rate limit keyed on principal (`auth` category).
 *   - Per-call accounting in `llm_usage` (source='proxy') — input/output/
 *     cache tokens + derived cost_usd. Upstream errors don't mint usage rows.
 *   - Body size capped via `LLM_PROXY_LIMITS.max_request_bytes`
 *     (default 10 MiB).
 *
 * A loop this platform hosts, a run's or a chat message's, reaches the same pipeline with no route
 * and no credential: `inProcessLlmProxy` (`services/llm-proxy/call.ts`).
 *
 * Observability:
 *   - `X-Run-Id` request header (optional) pins
 *     a call to a specific `runs` row so cost rolls up per-run. The id is
 *     validated against the principal (org + space + actor for JWT
 *     users) before the upstream call — see `requireAttributableRun`.
 *   - Audit log on every call (authMethod, principalId, preset, status,
 *     duration).
 *   - RFC 9209 `Proxy-Status`: `received-status` on a relayed upstream
 *     response, `error` on the proxy's own (`lib/proxy-status.ts`).
 */

import { Hono } from "hono";
import type { Context } from "hono";
import { rateLimit } from "../middleware/rate-limit.ts";
import { requirePermission } from "../middleware/require-permission.ts";
import { invalidRequest } from "../lib/errors.ts";
import { assertBearerOnly } from "../lib/bearer-only.ts";
import { proxyStatusMarker } from "../lib/proxy-status.ts";
import {
  LLM_PROXY_PRESET_PARAM,
  llmProxyRoutePattern,
  type ProxiedApiShape,
} from "@appstrate/runner-pi/llm-proxy-routes";
import { requireAttributableRun } from "../services/state/runs.ts";
import { requestPayerUserId } from "../services/model-providers/credential-chain.ts";
import { enforceSystemProxyAdmission } from "../services/system-proxy-admission.ts";
import { PROXIED_API_SHAPES, serveLlmProxyCall } from "../services/llm-proxy/call.ts";
import { buildLlmProxyPrincipal } from "../services/llm-proxy/types.ts";
import { getLlmProxyLimits, type LlmProxyLimits } from "../services/proxy-limits.ts";
import type { Actor } from "../lib/actor.ts";
import type { AppEnv } from "../types/index.ts";

export function createLlmProxyRouter() {
  const router = new Hono<AppEnv>();
  const limits = getLlmProxyLimits();
  router.use("/*", proxyStatusMarker());

  for (const apiShape of PROXIED_API_SHAPES) {
    // Past `llm-proxy:call` the RUN named by `X-Run-Id`
    // decides — a jwt principal may only bill a run it launched
    // (`requireAttributableRun`).
    router.post(
      llmProxyRoutePattern(apiShape),
      rateLimit(limits.rate_per_min),
      requirePermission("llm-proxy", "call"),
      async (c) => handleProxy(c, apiShape, limits),
    );
  }

  return router;
}

async function handleProxy(
  c: Context<AppEnv>,
  apiShape: ProxiedApiShape,
  limits: LlmProxyLimits,
): Promise<Response> {
  assertBearerOnly(c.get("authMethod"), "LLM proxy");

  const apiKeyId = c.get("apiKeyId");
  const orgId = c.get("orgId");
  const userId = c.get("user").id;
  const principal = buildLlmProxyPrincipal({ apiKeyId, orgId, userId });

  const runIdHeader = c.req.header("X-Run-Id");
  const runId = runIdHeader && runIdHeader.length > 0 ? runIdHeader : null;
  // CRIT-07 guard — `X-Run-Id` is caller-supplied and feeds
  // `llm_usage.run_id` → `computeRunSpend` → `runs.cost`. Validate it against
  // the principal BEFORE the upstream call so a caller with `llm-proxy:call`
  // cannot bill LLM cost onto an arbitrary (even cross-tenant) run. A `jwt_user` must own it, and
  // so must the end-user an API key names; a key naming none need not, its space's runs
  // legitimately carrying other actors. This bounds ATTRIBUTION only;
  // `enforceSystemProxyAdmission` gates spend.
  const endUser = c.get("endUser");
  const keyOwner: Actor | null = endUser ? { type: "end_user", id: endUser.id } : null;
  const runAttribution = runId
    ? await requireAttributableRun({
        orgId: principal.orgId,
        runId,
        spaceId: c.get("spaceId"),
        owner: principal.kind === "jwt_user" ? { type: "user", id: principal.userId } : keyOwner,
      })
    : null;
  if (runAttribution && !runAttribution.packageId) {
    throw invalidRequest(`run ${runAttribution.id} has no agent package attribution`);
  }
  const usageContext = runAttribution
    ? ({
        context: "run",
        packageId: runAttribution.packageId!,
        // ATTRIBUTION DATA, NOT A GATING INPUT. The admission seam reports this
        // onward as the `beforeUsage` `executionPlane` fact (platform-origin →
        // `"platform"`, otherwise `"remote"`) so a metering module can tell
        // platform compute from caller-supplied compute. It must never decide
        // WHETHER the hook fires: this field's previous life as half of an
        // "already admitted at preflight" skip condition was an admission
        // bypass, and the seam now gates every run-context system call.
        runOrigin: runAttribution.runOrigin,
      } as const)
    : null;

  return serveLlmProxyCall(c, apiShape, limits, {
    principal,
    payerUserId: requestPayerUserId(c),
    runId,
    chatSessionId: null,
    presetId: c.req.param(LLM_PROXY_PRESET_PARAM),
    beforeUpstream: (resolved) => enforceSystemProxyAdmission({ orgId, resolved, usageContext }),
  });
}
