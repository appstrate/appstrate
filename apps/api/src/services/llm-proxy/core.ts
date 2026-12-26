// SPDX-License-Identifier: Apache-2.0

/**
 * Protocol-agnostic core of `/api/llm-proxy/*`.
 *
 * Pipeline:
 *   1. Parse the JSON body, extract the preset id (`model`, or a URL segment), reject
 *      anything that doesn't look like a chat/messages payload.
 *   2. Resolve the preset against `org_models` + `model_provider_credentials`
 *      via `loadModel()`. Fail closed on protocol mismatch.
 *   3. Substitute the preset id → real upstream id, forward to the adapter's
 *      upstream base URL with adapter-specific headers.
 *   4. When the provider answers that the connection's quota is exhausted, resolve the preset
 *      again and send the same call to the connection that serves it now, each at most once.
 *   5. Stream the response through to the caller verbatim; tap the
 *      bytes in parallel (via `tee()`) to parse usage for accounting.
 *   6. Insert one `llm_usage` row (source="proxy") with cost = Σ(tokens × cost/1e6).
 *
 * No other retry, zero body rewrites beyond `model` and `prepareRequest`. Anthropic prompt
 * caching blocks, extended-thinking, tool use — all pass untouched.
 */

import { loadModel, loadRunModel, requireBoundModel, type BoundModel } from "../org-models.ts";
import { logger } from "../../lib/logger.ts";
import { ApiError, invalidRequest } from "../../lib/errors.ts";
import {
  proxyProblem,
  relayedProxyStatus,
  upstreamFailureDetail,
  type UpstreamFailureCode,
} from "../../lib/proxy-status.ts";
import { EncryptionKeyUnavailableError } from "../../lib/stored-credential.ts";
import {
  LLM_FIRST_RESPONSE_TIMEOUT_MS,
  LLM_NON_STREAMING_TIMEOUT_MS,
  parseProxyRequest,
} from "./helpers.ts";
import { DEFAULT_MAX_REQUEST_BYTES, forwardMeteredResponse, usageFrameBound } from "./metering.ts";
import {
  observeRefusal,
  observeReplyEnd,
  type ConnectionCall,
} from "../model-providers/quota-set-aside.ts";
import { refusesApiKey } from "../model-providers/refused-key.ts";
import type { LlmProxyAdapter, LlmProxyPrincipal } from "./types.ts";
import { llmProxyUpstreamPath, type ProxiedApiShape } from "@appstrate/runner-pi/llm-proxy-routes";
import { getErrorMessage } from "@appstrate/core/errors";
import { checkEgressUrl, egressGuardedFetch } from "../../lib/egress-host-guard.ts";
import { SsrfBlockedError } from "@appstrate/core/ssrf";
import { getModelProvider } from "../model-providers/registry.ts";
import {
  clearModelCredentialRejections,
  isStoredModelSecret,
  recordModelCredentialRejection,
} from "../model-providers/credentials.ts";
import type { ModelSwap } from "@appstrate/core/sidecar-types";

interface ProxyCallInputs {
  adapter: LlmProxyAdapter;
  principal: LlmProxyPrincipal;
  /**
   * Who pays for a member-paid model: the public route's `requestPayerUserId(c)`, or
   * the payer a run recorded at launch (`runs.payer_user_id`).
   */
  payerUserId: string | null;
  /** A run's own inference: the credential it launched with (`runs.model_credential_id`). */
  runCredentialId?: string | null;
  /** Forwarded to `llm_usage.run_id`. Populated from the `X-Run-Id` header. */
  runId: string | null;
  /**
   * Forwarded to `llm_usage.chat_session_id`: the conversation a title is written for, given by
   * the platform's own call; null for any call over HTTP, and for a message's (its run's).
   */
  chatSessionId: string | null;
  /**
   * The preset this call is bound to, whatever the body's `model` names: the
   * run's for its own inference, else the one in the URL.
   */
  presetId?: string;
  /** Platform `Request-Id`, for the upstream-error log. */
  requestId: string;
  incomingHeaders: Headers;
  rawBody: Uint8Array;
  /**
   * Injected for tests; production omits it. The upstream call always goes
   * through `egressGuardedFetch` — when this seam is injected, the guard
   * still runs its per-hop host checks but delegates the connection to the
   * injected fetch (the address pin is skipped, per the `guardedFetch`
   * contract). The production default (no injection) is the pinned path.
   */
  fetchImpl?: typeof fetch;
  /** Override the request-body cap. Defaults to 10 MiB. */
  maxRequestBytes?: number;
  /**
   * Admission seam invoked after the preset is resolved, before any upstream
   * request. The route wires this to the module `beforeUsage` hook with its
   * validated chat/run context.
   *
   * Invoked for EVERY resolved preset, org-owned ones included. Whether the
   * preset spends a platform-supplied credential is a FACT the seam reports
   * onward (`credentialSource`), never a filter applied here: a BYOK call still
   * occupies the platform's proxy and belongs to an operation the platform may
   * be funding elsewhere, so the decision that it costs nothing belongs to the
   * metering module. Do not re-introduce an `isSystemModel` guard around this
   * call — that guard was the admission bypass this seam exists to close.
   */
  beforeUpstream?: (resolved: BoundModel, presetId: string) => Promise<void>;
}

export class LlmProxyUnsupportedModelError extends Error {
  constructor(presetId: string) {
    super(`Model preset "${presetId}" is not enabled for this organization.`);
    this.name = "LlmProxyUnsupportedModelError";
  }
}

export class LlmProxyModelApiMismatchError extends Error {
  constructor(
    public readonly presetId: string,
    public readonly expected: string,
    public readonly actual: string,
    aliased = false,
  ) {
    super(
      // For an alias the backing apiShape is masked on the public DTO
      // (`projectAliasedModel` nulls it), so naming `actual` here would leak
      // the backing protocol family to the caller. `actual` stays a property
      // for server-side logging; only non-aliased presets get the detail.
      aliased
        ? `Model "${presetId}" is not served by this endpoint.`
        : `Model "${presetId}" uses "${actual}"; this endpoint serves "${expected}". Use the endpoint for "${actual}".`,
    );
    this.name = "LlmProxyModelApiMismatchError";
  }
}

/**
 * Thrown when an OAuth-subscription model is requested through this generic
 * gateway. The gateway forges nothing — a raw bearer alone won't satisfy a
 * subscription upstream — so subscription providers have no path here.
 * Subscription models are served exclusively by the Pi engine (the loop of a
 * run or of a chat message, holding its subscription token), where pi-ai emits the provider's own
 * subscription request shape.
 */
export class LlmProxyUnsupportedSubscriptionError extends Error {
  // `providerId` stays a public property for server-side logging, but the
  // message must not name it — the backing provider of an aliased model is
  // never caller-facing (alias masking).
  constructor(public readonly providerId: string) {
    super(
      `This model is backed by an OAuth subscription and cannot be served through ` +
        `this gateway (no fingerprint forging). Subscription models are only usable ` +
        `through the platform's own chat and agent runs. Use an API-key model instead.`,
    );
    this.name = "LlmProxyUnsupportedSubscriptionError";
  }
}

export async function proxyLlmCall(inputs: ProxyCallInputs): Promise<Response> {
  const maxBytes = inputs.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
  if (inputs.rawBody.byteLength > maxBytes) {
    throw invalidRequest(`Request body exceeds LLM_PROXY_LIMITS.max_request_bytes (${maxBytes})`);
  }

  const request = parseProxyRequest(inputs.rawBody, inputs.adapter.apiShape);
  const presetId = inputs.presetId ?? request.presetId;
  if (presetId === undefined) {
    throw new Error("llm-proxy: a shape whose URL names the model needs its preset from the URL");
  }
  let resolved = await resolvePresetForOrg(presetId, inputs, inputs.adapter.apiShape);

  // The ADAPTER makes the body meterable, for EVERY preset: an org-owned call
  // with no parseable usage is as unaccounted as a system one.
  const rewrite = (original: typeof request) =>
    original.rewriteModel(resolved.modelId, (body) => inputs.adapter.prepareRequest?.(body));
  const rewrittenBody = rewrite(request);

  // Gate EVERY proxy call immediately before the upstream request,
  // platform-paid and BYOK alike. This closes the remote-run path where run
  // creation cannot know whether the remote runner will later select a system
  // preset, and it stops the platform from deciding on the metering module's
  // behalf that an org-credential call is free (the seam reports
  // `credentialSource` and the module decides).
  await inputs.beforeUpstream?.(resolved, presetId);

  const send = (body: Uint8Array) => sendUpstream(inputs, presetId, resolved, body, request.stream);
  let { upstream, started } = await send(rewrittenBody);
  const tried = new Set([connectionAndSecret(resolved)]);
  while (await observeReply(inputs.principal.orgId, resolved, upstream)) {
    const next = await nextConnection(presetId, inputs, resolved.credentialSource, tried);
    if (!next) break;
    logger.info("llm-proxy: quota exhausted, call sent to the next connection", {
      requestId: inputs.requestId,
      runId: inputs.runId,
      presetId,
      status: upstream.status,
      credentialId: resolved.credentialId,
      nextCredentialId: next.credentialId,
    });
    void upstream.body?.cancel().catch(() => {});
    tried.add(connectionAndSecret(next));
    resolved = next;
    // Parsed again: `rewrite` edits what it is given.
    const original = parseProxyRequest(inputs.rawBody, inputs.adapter.apiShape);
    ({ upstream, started } = await send(rewrite(original)));
  }

  // Model-alias swap. When the resolved preset is an alias, the
  // upstream echoes the REAL id in its response `model` field (and may name it
  // in error prose). Rewrite it back to the alias on every response branch, so
  // a caller of `/api/llm-proxy/*` (incl. a dashboard `jwt_user`) never sees
  // the backing (`@appstrate/core/model-swap`).
  // The caller already speaks the backing's protocol, so nothing else is translated.
  const swap: ModelSwap | null = resolved.aliased
    ? { alias: presetId, real: resolved.modelId }
    : null;

  const call = connectionCall(inputs.principal.orgId, resolved);
  // Forward + meter, weaving in the alias-swap (every branch).
  const relayed = await forwardMeteredResponse(
    upstream,
    inputs.adapter,
    {
      principal: inputs.principal,
      runId: inputs.runId,
      chatSessionId: inputs.chatSessionId,
      presetId,
      resolved,
      started,
      requestId: inputs.requestId,
    },
    {
      swap,
      maxFrameChars: usageFrameBound(maxBytes),
      onReplyEnd: call ? (error) => observeReplyEnd(call, error) : undefined,
    },
  );
  // Under an alias the header repeats the response's own status, already projected: a vendor's own
  // code would name the backing. The one the provider sent stays in the server logs.
  relayed.headers.append(
    "Proxy-Status",
    relayedProxyStatus(swap ? relayed.status : upstream.status),
  );
  return relayed;
}

/** Send the call to the connection of `resolved`, and answer the provider's reply, whatever it is. */
async function sendUpstream(
  inputs: ProxyCallInputs,
  presetId: string,
  resolved: BoundModel,
  body: Uint8Array,
  stream: boolean,
): Promise<{ upstream: Response; started: number }> {
  const upstreamUrl = joinUpstreamUrl(
    resolved.baseUrl,
    llmProxyUpstreamPath(inputs.adapter.apiShape, resolved.modelId),
  );

  // SSRF pre-flight: an openai-compatible provider lets an org configure an
  // arbitrary baseUrl. `checkEgressUrl` gives the richer non-throwing decision
  // (URL parse → invalid-url, scheme floor, allowlist-aware literal + DNS
  // host gate) so a bad baseUrl maps to a clean 400 with the block reason
  // logged server-side. The resolved base URL is the real backing endpoint —
  // server-log-only (logged here); the caller-facing message must not embed
  // it or the block reason. The WIRE call below re-runs the same guard per
  // hop and pins the connection — this check is UX/logging, not the defence.
  const egress = await checkEgressUrl(upstreamUrl);
  if (!egress.ok) {
    logger.error("llm-proxy: refused blocked upstream (SSRF)", {
      presetId,
      upstreamUrl,
      reason: egress.reason,
      detail: egress.detail,
    });
    if (egress.detail === "resolution-failed")
      throw unreachableUpstream(presetId, "upstream_unresolvable");
    throw blockedUpstream(presetId);
  }

  const upstreamHeaders = inputs.adapter.buildUpstreamHeaders(
    inputs.incomingHeaders,
    resolved.apiKey,
  );

  const started = Date.now();
  let upstream: Response;
  try {
    // Canonical SSRF-guarded transport (same primitive as the credential
    // proxy): per-hop DNS re-validation and — on the production path (no
    // injected fetchImpl) — a connection PINNED to the validated address
    // while preserving `Host` + TLS SNI, closing the check-then-fetch
    // DNS-rebind TOCTOU that a bare `fetch(upstreamUrl)` reopens after the
    // pre-flight above.
    //
    // maxRedirects: 0 — an inference endpoint has no legitimate reason to
    // redirect, and following one would replay the provider API key (in
    // `upstreamHeaders`) against whatever host the redirect names.
    //
    // timeoutMs — a real first-response (HEADERS) bound, chosen per request
    // shape. The guard's timer is detached the moment the response returns, so
    // it never touches a slow-but-healthy body; what it guarantees is that an
    // upstream which never answers is reclaimed instead of hanging for as long
    // as the caller keeps its socket open.
    //
    // This used to be `timeoutMs: 0` — no deadline at all — and the reason was
    // sound: a NON-STREAMING completion legitimately holds its headers for the
    // whole generation, so the guard's 30 s default would have cut off any
    // completion longer than half a minute. That reason is preserved, not
    // discarded: `stream: false` gets 10 min (the vendor SDKs' own
    // non-streaming default), and only the streaming shape — which must emit
    // its first SSE frame within seconds — gets the tight 60 s bound.
    // Inter-chunk silence AFTER the headers is a different problem with a
    // different instrument — the idle bound both `tee()` branches carry in
    // `./metering.ts` (`guardSseTeardown` on the client branch, `tapSseUsage`
    // on the metering one), which is what reclaims a stream that dies after
    // its headers landed.
    upstream = await egressGuardedFetch(
      upstreamUrl,
      {
        method: "POST",
        headers: upstreamHeaders,
        body,
      },
      {
        maxRedirects: 0,
        timeoutMs: stream ? LLM_FIRST_RESPONSE_TIMEOUT_MS : LLM_NON_STREAMING_TIMEOUT_MS,
        logger,
        ...(inputs.fetchImpl ? { fetchImpl: inputs.fetchImpl } : {}),
      },
    );
  } catch (err) {
    if (err instanceof SsrfBlockedError && err.reason !== "resolution-failed") {
      // A hop the pre-flight passed got blocked at wire time (DNS rebind
      // between check and connect, or an upstream redirect — refused
      // outright via maxRedirects: 0). Same caller-facing message as the
      // pre-flight: never leak the host or block reason.
      logger.error("llm-proxy: refused blocked upstream (SSRF)", {
        presetId,
        upstreamUrl,
        reason: err.reason,
        host: err.host,
      });
      throw blockedUpstream(presetId);
    }
    const code =
      err instanceof SsrfBlockedError
        ? "upstream_unresolvable"
        : (err as { name?: unknown } | null)?.name === "TimeoutError"
          ? "upstream_timeout"
          : "upstream_unreachable";
    // A silent provider is a `warn`; one we cannot reach may be our own egress.
    logger[code === "upstream_timeout" ? "warn" : "error"]("llm-proxy: upstream fetch failed", {
      presetId,
      upstreamUrl,
      code,
      error: getErrorMessage(err),
    });
    throw unreachableUpstream(presetId, code);
  }
  return { upstream, started };
}

/**
 * What the reply says of the connection that was called, its key and its quota. Answers whether
 * the quota is exhausted, and leaves the reply whole.
 */
async function observeReply(
  orgId: string,
  resolved: BoundModel,
  upstream: Response,
): Promise<boolean> {
  // Only an org's own credential can be revoked from under it; the headers
  // that could forge a refusal are never forwarded (`forwardedLlmRequestHeaders`).
  if (resolved.credentialId && (await refusesApiKey(upstream))) {
    await recordModelCredentialRejection(orgId, resolved.credentialId, resolved.apiKey);
  } else if (upstream.ok && resolved.credentialId) {
    clearModelCredentialRejections(orgId, resolved.credentialId).catch((err: unknown) =>
      logger.warn("llm-proxy: could not clear the credential's rejection streak", {
        credentialId: resolved.credentialId,
        error: getErrorMessage(err),
      }),
    );
  }
  const call = connectionCall(orgId, resolved);
  return call !== null && observeRefusal(call, upstream);
}

/** The call as its connection's quota is concerned; null on the platform's own key. */
function connectionCall(
  orgId: string,
  { credentialId, modelId, apiKey }: BoundModel,
): ConnectionCall | null {
  if (!credentialId) return null;
  const isCurrent = () => isStoredModelSecret(orgId, credentialId, apiKey);
  return { orgId, credentialId, modelId, isCurrent };
}

const connectionAndSecret = ({ credentialId, apiKey }: BoundModel) => `${credentialId}:${apiKey}`;

/**
 * The connection that serves the preset now that the last one called is set aside, or null: the
 * caller then gets that one's refusal. The call was admitted once, for `admitted`: a connection
 * someone else pays for would need an admission of its own. A connection already `tried` serves
 * again only with another secret: its key was replaced since.
 */
async function nextConnection(
  presetId: string,
  inputs: ProxyCallInputs,
  admitted: BoundModel["credentialSource"],
  tried: ReadonlySet<string>,
): Promise<BoundModel | null> {
  try {
    const next = await resolvePresetForOrg(presetId, inputs, inputs.adapter.apiShape);
    return next.credentialSource === admitted && !tried.has(connectionAndSecret(next))
      ? next
      : null;
  } catch (err) {
    logger.warn("llm-proxy: no other connection could be resolved", {
      requestId: inputs.requestId,
      presetId,
      error: getErrorMessage(err),
    });
    return null;
  }
}

/** The model's upstream resolves into a blocked range: never names the host or the reason. */
function blockedUpstream(presetId: string): ApiError {
  return proxyProblem(
    "blocked_target",
    `Model "${presetId}" resolves to a blocked address — refusing to proxy.`,
  );
}

/** The model's upstream failed at transport level (502 / 504); names neither host nor cause. */
function unreachableUpstream(presetId: string, code: UpstreamFailureCode): ApiError {
  return proxyProblem(
    code,
    `${upstreamFailureDetail(`The upstream of model "${presetId}"`, code)}.`,
  );
}

async function resolvePresetForOrg(
  presetId: string,
  inputs: ProxyCallInputs,
  expectedApi: ProxiedApiShape,
): Promise<BoundModel> {
  const orgId = inputs.principal.orgId;
  let loaded: Awaited<ReturnType<typeof loadModel>>;
  try {
    loaded =
      inputs.runCredentialId !== undefined
        ? await loadRunModel(orgId, presetId, {
            credentialId: inputs.runCredentialId,
            payerUserId: inputs.payerUserId,
          })
        : await loadModel(orgId, presetId, inputs.payerUserId, { viaProxy: true });
  } catch (err) {
    if (err instanceof EncryptionKeyUnavailableError) {
      throw proxyProblem("encryption_key_unavailable", err.message);
    }
    throw err;
  }
  if (!loaded) {
    throw new LlmProxyUnsupportedModelError(presetId);
  }
  if (loaded.apiShape !== expectedApi) {
    throw new LlmProxyModelApiMismatchError(presetId, expectedApi, loaded.apiShape, loaded.aliased);
  }
  const resolved = requireBoundModel(loaded, inputs.payerUserId);

  // No fingerprint forging: an OAuth-subscription provider has no path through
  // this generic gateway (a bare bearer won't satisfy a subscription upstream).
  // Subscription chat runs on the in-process Pi engine (module-chat), not here;
  // a subscription run's loop calls its upstream directly. Reject them here.
  if (getModelProvider(resolved.providerId)?.authMode === "oauth2") {
    throw new LlmProxyUnsupportedSubscriptionError(resolved.providerId);
  }

  return resolved;
}

function joinUpstreamUrl(base: string, path: string): string {
  const trimmedBase = base.replace(/\/+$/, "");
  const normalisedPath = path.startsWith("/") ? path : `/${path}`;
  return `${trimmedBase}${normalisedPath}`;
}
