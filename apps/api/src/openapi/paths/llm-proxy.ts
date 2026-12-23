// SPDX-License-Identifier: Apache-2.0

import { problemContent } from "../responses.ts";
import { PROXY_STATUS_HEADER } from "../headers.ts";
import {
  LLM_PROXY_MOUNT,
  LLM_PROXY_PRESET_PARAM,
  LLM_PROXY_ROUTES,
  RUN_LLM_PROXY_MOUNT,
  llmProxyUrlPath,
  type ProxiedApiShape,
} from "@appstrate/runner-pi/llm-proxy-routes";

/**
 * LLM proxy endpoints — server-side model injection and per-call metering for
 * API callers (remote runs, the CLI, chat) under `LLM_PROXY_MOUNT`, and for a
 * platform run's own inference under `RUN_LLM_PROXY_MOUNT`. Route
 * implementation: `apps/api/src/routes/llm-proxy.ts`.
 *
 * Each protocol family gets its own concrete endpoint
 * so callers hit the upstream shape they already know (OpenAI Chat
 * Completions, OpenAI Responses, Anthropic Messages, Mistral Chat Completions,
 * Gemini `streamGenerateContent`).
 *
 * The path KEYS are derived from `LLM_PROXY_ROUTES` (`@appstrate/runner-pi`),
 * the same table `routes/llm-proxy.ts` mounts from — they are not spelled out
 * again here. That is load-bearing rather than tidy: `verify-openapi` cannot
 * read the route file (the mounted path is a call, not a literal), so it lists
 * that file in `SKIP_FILES` and allowlists these paths on the spec side.
 * With both sides reading one table, a change to a `baseSuffix` moves the
 * mounted route and this document together, and the gate's blindness costs
 * nothing. Spelling the paths here by hand is what would let the published
 * contract drift from a live endpoint with every check still green.
 */

const baseParameters = [
  {
    name: "X-Run-Id",
    in: "header",
    required: false,
    description:
      "Optional run id (`run_…`) to attribute the call to. Populated by " +
      "`appstrate run` once the platform mints a remote run record; rolls " +
      "up into the run's cost/token totals.",
    schema: { type: "string" },
  },
  // No `Idempotency-Key`: these routes have never mounted `idempotency()`
  // (verified across every revision of `routes/llm-proxy.ts` since the
  // endpoint landed), so the parameter this file used to declare — "replays
  // are served from the stored response for 24h" — was a promise the runtime
  // never kept. It now reads as one: `idempotencyGuard` answers
  // `400 idempotency_not_supported` here like on any other unsupported
  // mutating route.
] as const;

/** Path parameters of a shape whose URL names the model. */
const urlModelParameters = [
  {
    name: LLM_PROXY_PRESET_PARAM,
    in: "path",
    required: true,
    description: "Appstrate model preset id (NOT an upstream model id), percent-encoded.",
    schema: { type: "string" },
  },
  {
    name: "model",
    in: "path",
    required: true,
    description:
      "The model id the vendor client writes in its URL. Ignored: the upstream model is the preset's.",
    schema: { type: "string" },
  },
] as const;

/** A 401 is the caller's credential refused, or the provider's refusal relayed. */
const unauthorized = {
  description:
    "The caller's credential was refused (problem body, `WWW-Authenticate` challenge, " +
    "`Proxy-Status: appstrate; error=proxy_internal_response`), or the provider refused the " +
    "model's key (relayed body, `Proxy-Status: appstrate; received-status=401`, no challenge).",
  headers: {
    ...PROXY_STATUS_HEADER,
    "WWW-Authenticate": { $ref: "#/components/headers/WWWAuthenticate" },
  },
  content: { ...problemContent, "application/json": { schema: { type: "object" } } },
} as const;

const baseResponses = {
  "200": {
    description:
      "Upstream response forwarded verbatim. For streaming requests " +
      "(`stream: true`, or any Gemini call), the response is `text/event-stream`; otherwise " +
      "`application/json`.",
    headers: PROXY_STATUS_HEADER,
    content: {
      // Upstream provider response forwarded verbatim — an arbitrary
      // provider-shaped JSON object. Permissive
      // passthrough schema so verify-openapi's "every 2xx JSON declares a
      // schema" gate is satisfied without over-constraining the proxied body.
      "application/json": { schema: { type: "object", additionalProperties: true } },
      "text/event-stream": { schema: { type: "string" } },
    },
  },
  "400": {
    description:
      "Validation error — malformed body, missing/empty `model` where the body names " +
      "the preset, a field the proxy cannot meter, model preset not enabled for this org, preset's protocol does not " +
      "match this endpoint (use the corresponding " +
      "endpoint for its protocol instead), the preset's provider is an " +
      "OAuth subscription with no proxyable gateway (connect an API-key " +
      "provider instead), or request body exceeds " +
      "the per-call `LLM_PROXY_LIMITS.max_request_bytes` cap (default 10 MiB). " +
      "`usage_context_required` — a platform-provided model " +
      "called without a valid `X-Run-Id` or the first-party chat loopback while a metering " +
      "module is loaded.",
    headers: PROXY_STATUS_HEADER,
    content: problemContent,
  },
  "401": unauthorized,
  "402": {
    description:
      "A metering module's `beforeUsage` hook refused the call for payment (e.g. credits " +
      "exhausted); `code` is the module's. RFC 9457 problem+json.",
    headers: PROXY_STATUS_HEADER,
    content: problemContent,
  },
  "403": {
    description:
      "Forbidden — principal lacks `llm-proxy:call`, a non-bearer auth " +
      "method was used (cookie sessions and any unknown/unrecognized auth " +
      "strategy are rejected; bearer only), or a metering module's `beforeUsage` hook " +
      "refused the call on another ground (`code` is the module's). `blocked_target` — the " +
      "model's upstream resolves into a blocked network range (`Proxy-Status` error " +
      "`destination_ip_prohibited`).",
    headers: PROXY_STATUS_HEADER,
    content: problemContent,
  },
  "409": {
    description:
      "`org_deleting` — the organization's deletion is reserved, so no new " +
      "metered usage is admitted. `model_credential_required` — the preset is an " +
      "model no connection of its configuration serves for the caller (the organization has " +
      "none that serves it and the caller has no usable personal one; a run: the connection it " +
      "launched with is gone). RFC 9457 problem+json.",
    headers: PROXY_STATUS_HEADER,
    content: problemContent,
  },
  "413": {
    description:
      "Request body exceeds the global `API_BODY_LIMIT_BYTES` cap (enforced " +
      "by the body-limit middleware).",
    headers: PROXY_STATUS_HEADER,
    content: problemContent,
  },
  "429": { $ref: "#/components/responses/RateLimited" },
  "500": { $ref: "#/components/responses/InternalServerError" },
  "502": {
    description:
      "`upstream_unresolvable` — the model's upstream host has no DNS answer (`Proxy-Status` " +
      "error `dns_error`); `upstream_unreachable` — the connection to it failed " +
      "(`destination_unavailable`). Names neither the host nor the cause. No usage recorded.",
    headers: PROXY_STATUS_HEADER,
    content: problemContent,
  },
  "503": {
    description:
      "`encryption_key_unavailable` — the model's connection is encrypted under a key " +
      "id missing from the platform's keyring. Operator configuration; nothing is sent " +
      "upstream and no usage is recorded (`Proxy-Status` error `proxy_configuration_error`).",
    headers: PROXY_STATUS_HEADER,
    content: problemContent,
  },
  "504": {
    description:
      "`upstream_timeout` — the upstream sent no response headers in time: " +
      "`LLM_PROXY_FIRST_RESPONSE_TIMEOUT_MS` (default 60 s) for a streaming request, 10 min " +
      "otherwise (`Proxy-Status` error `http_response_timeout`). No usage recorded.",
    headers: PROXY_STATUS_HEADER,
    content: problemContent,
  },
  default: {
    description:
      "An upstream provider error, relayed verbatim at the upstream's own status (any " +
      "non-2xx, a status listed above included) with its body, marked " +
      "`Proxy-Status: appstrate; received-status=<n>` — which is how a caller tells it " +
      "from the proxy's own problem document. No usage recorded.",
    headers: PROXY_STATUS_HEADER,
    content: { "application/json": { schema: { type: "object" } } },
  },
} as const;

export const llmProxyPaths = {
  [`${LLM_PROXY_MOUNT}${llmProxyUrlPath("openai-completions")}`]: {
    post: {
      operationId: "llmProxyOpenaiChatCompletions",
      "x-appstrate-space": { kind: "organization" },
      tags: ["LLM Proxy"],
      summary: "OpenAI Chat Completions — with server-side model injection",
      description:
        "Wire-compatible with the OpenAI `/v1/chat/completions` endpoint. " +
        "The caller supplies `body.model` as an Appstrate **model preset id** " +
        "(e.g. `m_` or a SYSTEM_PROVIDER_KEYS preset); the platform resolves " +
        "the preset against `org_models` + `model_provider_credentials`, " +
        "substitutes the real upstream model id, injects the upstream API " +
        "key, and forwards the request. Streaming responses pass through " +
        "unchanged; usage is tapped in parallel for accounting.\n\n" +
        "Authentication: bearer only — API key with the `llm-proxy:call` " +
        "scope (headless) or an OIDC-issued JWT (interactive CLI device-flow, " +
        "dashboard access token). Cookie sessions are rejected.",
      security: [{ bearerApiKey: [] }, { bearerJwt: [] }],
      parameters: baseParameters,
      requestBody: {
        description:
          "OpenAI Chat Completions payload, with `model` replaced by an " +
          "Appstrate model preset id. All other fields (`messages`, `tools`, " +
          "`stream`, `response_format`, …) pass through untouched.",
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["model", "messages"],
              properties: {
                model: {
                  type: "string",
                  description: "Appstrate model preset id (NOT an upstream model id).",
                },
                messages: { type: "array", items: { type: "object" } },
                stream: { type: "boolean" },
              },
              additionalProperties: true,
            },
          },
        },
      },
      responses: baseResponses,
    },
  },
  [`${LLM_PROXY_MOUNT}${llmProxyUrlPath("openai-responses")}`]: {
    post: {
      operationId: "llmProxyOpenaiResponses",
      "x-appstrate-space": { kind: "organization" },
      tags: ["LLM Proxy"],
      summary: "OpenAI Responses — with server-side model injection",
      description:
        "Wire-compatible with the OpenAI `/v1/responses` endpoint (also spoken " +
        "by xAI). The caller supplies `body.model` as an Appstrate **model " +
        "preset id**; the platform resolves the preset, substitutes the real " +
        "upstream model id, injects the upstream API key as " +
        "`Authorization: Bearer`, and forwards the request. All other fields " +
        "(`input`, `instructions`, `tools`, `reasoning`, `stream`, …) pass " +
        "through untouched.\n\n" +
        "Streaming responses pass through unchanged; usage is read from the " +
        "terminal `response.completed` (or `response.incomplete`) event for " +
        "accounting.\n\n" +
        "Authentication: bearer only — API key with the `llm-proxy:call` " +
        "scope (headless) or an OIDC-issued JWT (interactive CLI device-flow, " +
        "dashboard access token). Cookie sessions are rejected.",
      security: [{ bearerApiKey: [] }, { bearerJwt: [] }],
      parameters: baseParameters,
      requestBody: {
        description:
          "OpenAI Responses payload, with `model` replaced by an Appstrate " +
          "model preset id. All other fields pass through untouched.",
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["model"],
              properties: {
                model: {
                  type: "string",
                  description: "Appstrate model preset id (NOT an upstream model id).",
                },
                input: {
                  oneOf: [{ type: "string" }, { type: "array", items: { type: "object" } }],
                },
                stream: { type: "boolean" },
              },
              additionalProperties: true,
            },
          },
        },
      },
      responses: baseResponses,
    },
  },
  [`${LLM_PROXY_MOUNT}${llmProxyUrlPath("anthropic-messages")}`]: {
    post: {
      operationId: "llmProxyAnthropicMessages",
      "x-appstrate-space": { kind: "organization" },
      tags: ["LLM Proxy"],
      summary: "Anthropic Messages — with server-side model injection",
      description:
        "Wire-compatible with the Anthropic `/v1/messages` endpoint. The " +
        "caller supplies `body.model` as an Appstrate **model preset id**; " +
        "the platform resolves the preset, substitutes the real upstream " +
        "model id, injects the `x-api-key` server-side, and forwards the " +
        "request. `cache_control` blocks, extended-thinking, custom tool use " +
        "— all pass through untouched. Features billed outside the reported " +
        "tokens are refused with a 400: `fallbacks` and Anthropic-defined " +
        "(server) tools. `anthropic-version` is forwarded and defaults to " +
        "`2023-06-01`; `anthropic-beta` keeps only the betas the Pi SDK sends.\n\n" +
        "Streaming responses pass through unchanged; usage is tapped in " +
        "parallel (merging `message_start` + `message_delta` frames) for " +
        "accounting.\n\n" +
        "Authentication: bearer only — API key with the `llm-proxy:call` " +
        "scope (headless) or an OIDC-issued JWT (interactive CLI device-flow, " +
        "dashboard access token). Cookie sessions are rejected.",
      security: [{ bearerApiKey: [] }, { bearerJwt: [] }],
      parameters: [
        ...baseParameters,
        {
          name: "anthropic-version",
          in: "header",
          required: false,
          description: "Forwarded verbatim to upstream. Defaults to `2023-06-01` when omitted.",
          schema: { type: "string" },
        },
        {
          name: "anthropic-beta",
          in: "header",
          required: false,
          description:
            "Filtered to the betas the Pi SDK sends (e.g. `interleaved-thinking-2025-05-14`); any other is dropped.",
          schema: { type: "string" },
        },
      ],
      requestBody: {
        description:
          "Anthropic Messages payload, with `model` replaced by an " +
          "Appstrate model preset id. All other fields (`messages`, `system`, " +
          "`tools`, `stream`, …) pass through untouched; `fallbacks` and " +
          "non-custom `tools` are refused.",
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["model", "messages"],
              properties: {
                model: {
                  type: "string",
                  description: "Appstrate model preset id (NOT an upstream model id).",
                },
                messages: { type: "array", items: { type: "object" } },
                system: { oneOf: [{ type: "string" }, { type: "array" }] },
                max_tokens: { type: "integer" },
                stream: { type: "boolean" },
              },
              additionalProperties: true,
            },
          },
        },
      },
      responses: baseResponses,
    },
  },
  [`${LLM_PROXY_MOUNT}${llmProxyUrlPath("mistral-conversations")}`]: {
    post: {
      operationId: "llmProxyMistralChatCompletions",
      "x-appstrate-space": { kind: "organization" },
      tags: ["LLM Proxy"],
      summary: "Mistral Chat Completions — with server-side model injection",
      description:
        "Wire-compatible with the Mistral `/v1/chat/completions` endpoint. " +
        "Despite the protocol family name (`mistral-conversations`, inherited " +
        "from pi-ai's registry), this endpoint targets Mistral's standard " +
        "OpenAI-compatible chat-completions API — NOT the Beta Conversations " +
        "agentic API at `/v1/conversations`. The caller supplies `body.model` " +
        "as an Appstrate **model preset id**; the platform resolves the " +
        "preset, substitutes the real upstream model id, injects the upstream " +
        "API key as `Authorization: Bearer`, and forwards the request. All " +
        "other fields (`messages`, `tools`, `tool_choice`, `temperature`, " +
        "`stream`, …) pass through untouched.\n\n" +
        "Streaming responses pass through unchanged; usage is tapped in " +
        "parallel for accounting when the caller opts in (terminal SSE frame " +
        "with `usage`, same convention as OpenAI).\n\n" +
        "Authentication: bearer only — API key with the `llm-proxy:call` " +
        "scope (headless) or an OIDC-issued JWT (interactive CLI device-flow, " +
        "dashboard access token). Cookie sessions are rejected.",
      security: [{ bearerApiKey: [] }, { bearerJwt: [] }],
      parameters: baseParameters,
      requestBody: {
        description:
          "Mistral Chat Completions payload, with `model` replaced by an " +
          "Appstrate model preset id. All other fields pass through untouched.",
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["model", "messages"],
              properties: {
                model: {
                  type: "string",
                  description: "Appstrate model preset id (NOT an upstream model id).",
                },
                messages: { type: "array", items: { type: "object" } },
                stream: { type: "boolean" },
              },
              additionalProperties: true,
            },
          },
        },
      },
      responses: baseResponses,
    },
  },
  [`${LLM_PROXY_MOUNT}${llmProxyUrlPath("google-generative-ai")}`]: {
    post: {
      operationId: "llmProxyGoogleStreamGenerateContent",
      "x-appstrate-space": { kind: "organization" },
      tags: ["LLM Proxy"],
      summary: "Gemini streamGenerateContent — with server-side model injection",
      description:
        "Wire-compatible with the Gemini API's `models/{model}:streamGenerateContent` " +
        "method: point a Google GenAI client's base URL at " +
        "`/api/llm-proxy/google-generative-ai/{preset}/v1beta`. The URL names the model, " +
        "so the Appstrate **model preset id** is the `{preset}` segment; the platform " +
        "resolves it, calls the preset's upstream model whatever `{model}` says, and " +
        "injects the upstream API key as `x-goog-api-key`. A key or any other query " +
        "parameter of the caller is not forwarded, nor is a `model` field in the body.\n\n" +
        "The response is always `text/event-stream`; usage is read from the last " +
        "`usageMetadata` for accounting. What Google bills outside these tokens is refused " +
        "with a 400, under its camelCase or snake_case name: tools other than " +
        "`functionDeclarations`, `cachedContent`, a `serviceTier` other than `standard`, " +
        "any output but text (`responseModalities`, `responseFormat`, `speechConfig`, " +
        "`imageConfig`), and media not priced like text: `fileData`, and an `inlineData` " +
        "of audio, of video or without a `mimeType`.\n\n" +
        "Authentication: bearer only — API key with the `llm-proxy:call` " +
        "scope (headless) or an OIDC-issued JWT (interactive CLI device-flow, " +
        "dashboard access token), in `Authorization`. Cookie sessions are rejected.",
      security: [{ bearerApiKey: [] }, { bearerJwt: [] }],
      parameters: [...urlModelParameters, ...baseParameters],
      requestBody: {
        description:
          "Gemini `GenerateContentRequest` payload. All fields but those refused pass " +
          "through untouched.",
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["contents"],
              properties: {
                contents: { type: "array", items: { type: "object" } },
                systemInstruction: { type: "object" },
                tools: { type: "array", items: { type: "object" } },
                generationConfig: { type: "object" },
              },
              additionalProperties: true,
            },
          },
        },
      },
      responses: baseResponses,
    },
  },
} as const;

const RUN_OPERATION_IDS: Record<ProxiedApiShape, string> = {
  "openai-completions": "runLlmProxyOpenaiChatCompletions",
  "openai-responses": "runLlmProxyOpenaiResponses",
  "anthropic-messages": "runLlmProxyAnthropicMessages",
  "mistral-conversations": "runLlmProxyMistralChatCompletions",
  "google-generative-ai": "runLlmProxyGoogleStreamGenerateContent",
};

/**
 * A platform run's own inference, one endpoint per shape at the same path
 * convention under `RUN_LLM_PROXY_MOUNT`. Route: `createRunLlmProxyRouter`.
 */
export const runLlmProxyPaths = Object.fromEntries(
  (Object.keys(RUN_OPERATION_IDS) as ProxiedApiShape[]).map((shape) => [
    `${RUN_LLM_PROXY_MOUNT}${llmProxyUrlPath(shape)}`,
    {
      post: {
        operationId: RUN_OPERATION_IDS[shape],
        "x-appstrate-space": { kind: "organization" },
        tags: ["Internal"],
        summary: `Run inference (${shape}) — metered by the platform LLM proxy`,
        description:
          "In-process only: dispatched by the loop the platform hosts for the run, " +
          "and answered 404 to any request over a socket. Auth via Bearer run token. Serves a running " +
          "platform-origin run whose model is platform-provided: the run's own " +
          "model is resolved and injected server-side whatever `body.model` " +
          "or the URL names, and each call is metered from the provider's response and " +
          "attributed to the run. Same request guards and response forwarding " +
          "as the corresponding `/api/llm-proxy/…` endpoint.",
        security: [{ bearerExecToken: [] }],
        ...(LLM_PROXY_ROUTES[shape].modelIn === "url" ? { parameters: urlModelParameters } : {}),
        requestBody: {
          description: "The provider payload for this protocol; `model` is ignored.",
          required: true,
          content: {
            "application/json": { schema: { type: "object", additionalProperties: true } },
          },
        },
        responses: {
          "200": baseResponses["200"],
          "400": {
            description:
              "Validation error — malformed or empty body, a field the proxy cannot " +
              "meter, or the run's model is not served by this endpoint.",
            headers: PROXY_STATUS_HEADER,
            content: problemContent,
          },
          "401": unauthorized,
          "403": {
            description:
              "The run is not running, is remote-origin, or its model is not a " +
              "platform-provided model pinned at launch.",
            headers: PROXY_STATUS_HEADER,
            content: problemContent,
          },
          "404": { $ref: "#/components/responses/NotFound" },
          "409": baseResponses["409"],
          "413": {
            description: "Request body exceeds `LLM_PROXY_LIMITS.max_request_bytes`.",
            headers: PROXY_STATUS_HEADER,
            content: problemContent,
          },
          "429": { $ref: "#/components/responses/RateLimited" },
          "500": baseResponses["500"],
          "502": baseResponses["502"],
          "504": baseResponses["504"],
          default: baseResponses.default,
        },
      },
    },
  ]),
);
