// SPDX-License-Identifier: Apache-2.0

/**
 * One call of the llm-proxy, whoever makes it: the two mounted routers (`routes/llm-proxy.ts`), and
 * a loop of this process that acts for a conversation, which needs neither route nor credential
 * ({@link inProcessLlmProxy}).
 */

import { Hono } from "hono";
import type { Context } from "hono";
import { recordLlmLatency } from "@appstrate/core/telemetry";
import {
  LLM_PROXY_MOUNT,
  llmProxyRoutePattern,
  type ProxiedApiShape,
} from "@appstrate/runner-pi/llm-proxy-routes";
import { invalidRequest } from "../../lib/errors.ts";
import { logger } from "../../lib/logger.ts";
import { errorHandler } from "../../middleware/error-handler.ts";
import { requestId } from "../../middleware/request-id.ts";
import type { AppEnv } from "../../types/index.ts";
import { inProcessFetch } from "../run-launcher/run-transport.ts";
import { getLlmProxyLimits, type LlmProxyLimits } from "../proxy-limits.ts";
import {
  proxyLlmCall,
  LlmProxyModelApiMismatchError,
  LlmProxyUnsupportedModelError,
  LlmProxyUnsupportedSubscriptionError,
} from "./core.ts";
import { openaiCompletionsAdapter } from "./openai.ts";
import { openaiResponsesAdapter } from "./openai-responses.ts";
import { anthropicMessagesAdapter } from "./anthropic.ts";
import { mistralConversationsAdapter } from "./mistral.ts";
import { googleGenerativeAiAdapter } from "./google.ts";
import type { LlmProxyAdapter } from "./types.ts";

// Protocol family → adapter; the paths come from `LLM_PROXY_ROUTES`.
const ADAPTERS: Record<ProxiedApiShape, LlmProxyAdapter> = {
  "openai-completions": openaiCompletionsAdapter,
  "openai-responses": openaiResponsesAdapter,
  "anthropic-messages": anthropicMessagesAdapter,
  "mistral-conversations": mistralConversationsAdapter,
  "google-generative-ai": googleGenerativeAiAdapter,
};

export const PROXIED_API_SHAPES = Object.keys(ADAPTERS) as ProxiedApiShape[];

/** The caller-specific half of a proxy call; the rest is shared by both entries. */
export type LlmProxyCaller = Pick<
  Parameters<typeof proxyLlmCall>[0],
  | "principal"
  | "payerUserId"
  | "runCredentialId"
  | "runId"
  | "chatSessionId"
  | "presetId"
  | "beforeUpstream"
>;

/**
 * Read the body, run the shared pipeline, log and time the call, and map the
 * proxy's client-validation refusals onto 400s.
 */
export async function serveLlmProxyCall(
  c: Context<AppEnv>,
  apiShape: ProxiedApiShape,
  limits: LlmProxyLimits,
  caller: LlmProxyCaller,
): Promise<Response> {
  const adapter = ADAPTERS[apiShape];
  const orgId = caller.principal.orgId;
  const buf = await c.req.arrayBuffer();
  if (buf.byteLength === 0) {
    throw invalidRequest("Request body is empty");
  }
  const rawBody = new Uint8Array(buf);

  const started = Date.now();
  try {
    const response = await proxyLlmCall({
      ...caller,
      adapter,
      requestId: c.get("requestId"),
      incomingHeaders: c.req.raw.headers,
      rawBody,
      maxRequestBytes: limits.max_request_bytes,
    });

    const durationMs = Date.now() - started;
    logger.info("llm-proxy call", {
      requestId: c.get("requestId"),
      authMethod: caller.principal.kind === "run" ? "run_token" : c.get("authMethod"),
      apiKeyId: caller.principal.kind === "api_key" ? caller.principal.apiKeyId : undefined,
      userId: caller.principal.kind === "run" ? undefined : caller.principal.userId,
      orgId,
      apiShape: adapter.apiShape,
      runId: caller.runId,
      status: response.status,
      durationMs,
    });

    // 4xx/5xx upstream replies are tagged `error.type` by the recorder
    // (status-code string, OTel semconv); 2xx points carry no error attribute.
    recordLlmLatency(durationMs, {
      api_shape: adapter.apiShape,
      status: response.status,
    });

    return response;
  } catch (err) {
    // Client-validation rejections are thrown before any upstream call, so
    // they must NOT pollute the upstream-latency histogram. Record latency
    // only for errors from an actual upstream attempt.
    if (err instanceof LlmProxyUnsupportedModelError) {
      throw invalidRequest(err.message);
    }
    if (err instanceof LlmProxyUnsupportedSubscriptionError) {
      // The backing provider id is masked in the caller-facing message
      // (alias masking) — log it server-side for diagnosability.
      logger.warn("llm-proxy: rejected OAuth-subscription model", {
        providerId: err.providerId,
        orgId,
      });
      throw invalidRequest(err.message, "model");
    }
    if (err instanceof LlmProxyModelApiMismatchError) {
      // Same: for an aliased preset the message hides `actual` — keep the
      // full mismatch detail in server logs.
      logger.warn("llm-proxy: model/endpoint apiShape mismatch", {
        presetId: err.presetId,
        expected: err.expected,
        actual: err.actual,
        orgId,
      });
      throw invalidRequest(err.message, "model");
    }
    // No `status`: the upstream attempt produced no response, which the
    // recorder tags as `error.type: "_OTHER"` (semconv fallback value).
    recordLlmLatency(Date.now() - started, {
      api_shape: adapter.apiShape,
    });
    throw err;
  }
}

/**
 * The llm-proxy for a caller this process vouches for: its attribution is given here, not read off
 * a credential, and no request leaves the process before the provider's own. A refusal is the
 * problem response the routes answer, which the model client reads as an HTTP error.
 */
export function inProcessLlmProxy(caller: LlmProxyCaller): typeof fetch {
  const app = new Hono<AppEnv>();
  const limits = getLlmProxyLimits();
  app.onError(errorHandler);
  app.use("/*", requestId());
  for (const apiShape of PROXIED_API_SHAPES) {
    app.post(`${LLM_PROXY_MOUNT}${llmProxyRoutePattern(apiShape)}`, (c) =>
      serveLlmProxyCall(c, apiShape, limits, caller),
    );
  }
  return inProcessFetch(async (request) => app.fetch(request));
}
