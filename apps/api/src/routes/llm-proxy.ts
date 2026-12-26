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
 * plus an adapter in the `ADAPTERS` map (`services/llm-proxy/call.ts`); the mount loop needs no edit, and
 * no route is hand-mounted beside it.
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
 * A platform run on an API-key model — platform-provided or the org's own —
 * reaches the same pipeline at `/internal/llm-proxy/<api>/*` with its run token,
 * dispatched in process by the loop this platform hosts and answered 404 to any
 * request over a socket — see {@link createRunLlmProxyRouter}. A conversation's message needs no
 * credential: `inProcessLlmProxy` (`services/llm-proxy/call.ts`).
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
import { bodyLimit } from "../middleware/body-limit.ts";
import { requirePermission } from "../middleware/require-permission.ts";
import { invalidRequest, forbidden, notFound } from "../lib/errors.ts";
import { isInProcessDispatch } from "../services/run-launcher/run-transport.ts";
import { assertBearerOnly, bearerCaller } from "../lib/bearer-only.ts";
import { proxyStatusMarker } from "../lib/proxy-status.ts";
import {
  LLM_PROXY_PRESET_PARAM,
  llmProxyRoutePattern,
  type ProxiedApiShape,
} from "@appstrate/runner-pi/llm-proxy-routes";
import { isServedByLlmProxy, requireAttributableRun } from "../services/state/runs.ts";
import { requestPayerUserId } from "../services/model-providers/credential-chain.ts";
import { enforceSystemProxyAdmission } from "../services/system-proxy-admission.ts";
import { PROXIED_API_SHAPES, serveLlmProxyCall } from "../services/llm-proxy/call.ts";
import { buildLlmProxyPrincipal } from "../services/llm-proxy/types.ts";
import { getLlmProxyLimits, type LlmProxyLimits } from "../services/proxy-limits.ts";
import type { AppEnv } from "../types/index.ts";
import { verifyRunToken } from "../lib/verify-run-token.ts";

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

/**
 * A platform run's own inference, at `RUN_LLM_PROXY_MOUNT`, called with the run
 * token by the loop this process hosts, through its in-process transport
 * (`services/run-launcher/run-transport.ts`). Serves the run's pinned model whatever the body
 * or the URL names. Rate-limited by the `/internal/*` limiter; the body cap below is the
 * only one (`index.ts` exempts the mount from the global cap).
 */
export function createRunLlmProxyRouter() {
  const router = new Hono<AppEnv>();
  const limits = getLlmProxyLimits();
  // Served only to this process's own loops: the same path over a socket, run token or not,
  // is a route that does not exist.
  router.use("/*", async (c, next) => {
    if (!isInProcessDispatch(c.req.raw)) throw notFound("Not found");
    return next();
  });
  router.use("/*", proxyStatusMarker());
  router.use("/*", bodyLimit(limits.max_request_bytes));

  for (const apiShape of PROXIED_API_SHAPES) {
    router.post(llmProxyRoutePattern(apiShape), async (c) => {
      const { runId, run } = await verifyRunToken(c);
      if (!isServedByLlmProxy(run) || run.modelId === null) {
        throw forbidden("This run's inference is not served by the platform LLM proxy");
      }
      const orgId = run.orgId;
      return serveLlmProxyCall(c, apiShape, limits, {
        principal: { kind: "run", orgId },
        payerUserId: run.payerUserId,
        runCredentialId: run.modelCredentialId,
        runId,
        chatSessionId: null,
        presetId: run.modelId,
        beforeUpstream: (resolved) =>
          enforceSystemProxyAdmission({
            orgId,
            resolved,
            usageContext: { context: "run_inference" },
          }),
      });
    });
  }
  return router;
}

async function handleProxy(
  c: Context<AppEnv>,
  apiShape: ProxiedApiShape,
  limits: LlmProxyLimits,
): Promise<Response> {
  assertBearerOnly(bearerCaller(c), "llm-proxy");

  const apiKeyId = c.get("apiKeyId");
  const orgId = c.get("orgId");
  const userId = c.get("user").id;
  const principal = buildLlmProxyPrincipal({ apiKeyId, orgId, userId });

  const runIdHeader = c.req.header("X-Run-Id");
  const runId = runIdHeader && runIdHeader.length > 0 ? runIdHeader : null;
  // CRIT-07 guard — `X-Run-Id` is caller-supplied and feeds
  // `llm_usage.run_id` → `computeRunSpend` → `runs.cost`. Validate it against
  // the principal BEFORE the upstream call so a caller with `llm-proxy:call`
  // cannot bill LLM cost onto an arbitrary (even cross-tenant) run. Only a `jwt_user` must own
  // it: an API key's space runs legitimately carry other actors. This bounds ATTRIBUTION only;
  // `enforceSystemProxyAdmission` gates spend.
  const runAttribution = runId
    ? await requireAttributableRun({
        orgId: principal.orgId,
        runId,
        spaceId: c.get("spaceId"),
        owner: principal.kind === "jwt_user" ? { type: "user", id: principal.userId } : null,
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
