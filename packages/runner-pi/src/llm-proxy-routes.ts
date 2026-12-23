// SPDX-License-Identifier: Apache-2.0

/**
 * The llm-proxy's route table — ONE declaration, read by every side of it.
 *
 * The proxy exposes a per-api-shape endpoint that a Pi/vendor client talks to
 * as if it were the real provider. That works only because our base URL mirrors
 * each vendor SDK's own path convention, and those conventions disagree:
 *
 *   - the OpenAI client appends `/chat/completions` (Responses: `/responses`),
 *     so `/v1` belongs in the BASE (`https://api.openai.com/v1`);
 *   - the Anthropic client appends `/v1/messages`, so the base is the bare host
 *     (`https://api.anthropic.com`);
 *   - the Mistral transport appends `/v1/chat/completions` — the Anthropic
 *     convention, not the OpenAI one;
 *   - the Google client appends `/models/{model}:streamGenerateContent`, so the
 *     version belongs in the base
 *     (`https://generativelanguage.googleapis.com/v1beta`), and the URL names
 *     the model, not the body.
 *
 * So the version sits in the base for the OpenAI and Google shapes and in the
 * suffix for the other two. That looks like an inconsistency and is not one, which is exactly
 * why it kept being copied by hand: the route table in `apps/api`, the chat
 * engine's base-URL builder and the CLI's each spelled the same three strings
 * out separately, each with its own long comment explaining the same rule, and
 * one of them told the reader to "check the result against the route declared
 * in apps/api/src/routes/llm-proxy.ts" — a manual step a shared table removes.
 *
 * This package is the shared home because every reader already depends on
 * it (`apps/api`, `apps/cli` and `packages/module-chat` all import from
 * `@appstrate/runner-pi` today), and it already owns the neighbouring
 * api-shape ↔ provider mapping.
 *
 * Adding a shape: derive the row from that client's own path building, and
 * nothing else changes — the proxy route, its OpenAPI path, the upstream path
 * and the base URL of every client all fall out of the entry.
 */

/** One proxied api shape's path convention. */
// Not exported: `as const satisfies Record<string, LlmProxyRoute>` below keeps
// the literal type, so no consumer ever names this — and knip flags an exported
// type with no reader, which is how the barrel export of it was caught.
interface LlmProxyRoute {
  /**
   * Where the wire names the model.
   *   - `body`: in `body.model`, where the client sends the Appstrate model id.
   *   - `url`: in the path the client appends (`{model}` in {@link sdkPath}). Pi
   *     shapes such a request from the id it writes there, so that slot holds the
   *     upstream id, and the Appstrate model id gets a path segment of its own
   *     ahead of {@link baseSuffix}.
   */
  readonly modelIn: "body" | "url";
  /**
   * Path segment that belongs in the BASE URL handed to the vendor client.
   * Empty when the client puts the whole versioned path in its own suffix.
   */
  readonly baseSuffix: string;
  /**
   * Path the vendor client appends to that base, and the proxy to the REAL
   * upstream base: our base mirrors the provider's base convention, which is
   * what lets one field serve both. `{model}` is the slot of a `url` row: the
   * proxy ignores what the client wrote in it and calls the model it resolved.
   */
  readonly sdkPath: string;
  /** Query the proxy sends upstream; the caller's own is never forwarded. */
  readonly upstreamQuery?: string;
}

/**
 * Every api shape the llm-proxy serves. A shape absent here is not proxyable —
 * `openai-codex-responses`, for instance, is oauth-subscription-only and an
 * operator can never point a custom endpoint at it.
 */
export const LLM_PROXY_ROUTES = {
  "openai-completions": { modelIn: "body", baseSuffix: "/v1", sdkPath: "/chat/completions" },
  "openai-responses": { modelIn: "body", baseSuffix: "/v1", sdkPath: "/responses" },
  "anthropic-messages": { modelIn: "body", baseSuffix: "", sdkPath: "/v1/messages" },
  "mistral-conversations": { modelIn: "body", baseSuffix: "", sdkPath: "/v1/chat/completions" },
  "google-generative-ai": {
    modelIn: "url",
    baseSuffix: "/v1beta",
    sdkPath: "/models/{model}:streamGenerateContent",
    // Without it Google streams one JSON array instead of SSE frames.
    upstreamQuery: "alt=sse",
  },
} as const satisfies Record<string, LlmProxyRoute>;

/** Where the proxy is mounted for API callers (API key, OIDC, chat loopback). */
export const LLM_PROXY_MOUNT = "/api/llm-proxy";

/**
 * Where the proxy is mounted for a platform run's own inference, authenticated
 * by the run token: reached in process by the loop the platform hosts, and
 * answered 404 to any request over a socket.
 */
export const RUN_LLM_PROXY_MOUNT = "/internal/llm-proxy";

type LlmProxyMount = typeof LLM_PROXY_MOUNT | typeof RUN_LLM_PROXY_MOUNT;

/** Api shapes the llm-proxy can route, derived from the table itself. */
export type ProxiedApiShape = keyof typeof LLM_PROXY_ROUTES;

/** Whether the llm-proxy serves this api shape. */
export function isProxiedApiShape(apiShape: string): apiShape is ProxiedApiShape {
  return apiShape in LLM_PROXY_ROUTES;
}

/** What a vendor client is configured with to reach one model through the proxy. */
interface LlmProxyClientTarget {
  /** The client's model id: what it sends, and what Pi shapes the request for. */
  id: string;
  baseUrl: string;
}

/**
 * How a client reaches `model` through the proxy, or null when its shape is not
 * proxyable. Per the row's `modelIn`, the Appstrate model id is the client's
 * model id, or a segment of its base URL beside the upstream id.
 *
 * The operator may include a trailing slash in CHAT_SELF_ORIGIN. Trim it before joining paths.
 */
export function llmProxyClientTarget(
  origin: string,
  model: {
    /** The Appstrate model id (preset, or alias). */
    id: string;
    /** The upstream model id. */
    modelId: string;
    apiShape: string;
  },
  mount: LlmProxyMount = LLM_PROXY_MOUNT,
): LlmProxyClientTarget | null {
  if (!isProxiedApiShape(model.apiShape)) return null;
  const { modelIn, baseSuffix } = LLM_PROXY_ROUTES[model.apiShape];
  const root = `${trimTrailingSlashes(origin)}${mount}/${model.apiShape}`;
  return modelIn === "url"
    ? { id: model.modelId, baseUrl: `${root}/${encodeURIComponent(model.id)}${baseSuffix}` }
    : { id: model.id, baseUrl: `${root}${baseSuffix}` };
}

/**
 * `url` without its trailing slashes. An index scan, not `replace(/\/+$/, "")`:
 * that regex is the polynomial-ReDoS shape (`js/polynomial-redos`), and callers
 * pass operator- or caller-supplied URLs.
 */
function trimTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47 /* "/" */) end--;
  return url.slice(0, end);
}

/** Path parameter holding the Appstrate model id on a `url` row. */
export const LLM_PROXY_PRESET_PARAM = "preset";

/**
 * Path the proxy listens on for one shape, relative to its mount, as an OpenAPI
 * path template: a client's base plus whatever the client appends to it.
 */
export function llmProxyUrlPath(apiShape: ProxiedApiShape): string {
  const { modelIn, baseSuffix, sdkPath } = LLM_PROXY_ROUTES[apiShape];
  const preset = modelIn === "url" ? `/{${LLM_PROXY_PRESET_PARAM}}` : "";
  return `/${apiShape}${preset}${baseSuffix}${sdkPath}`;
}

/**
 * {@link llmProxyUrlPath} as a Hono route pattern. A Hono parameter spans its
 * whole segment, so a literal after it goes into the parameter's own regex.
 */
export function llmProxyRoutePattern(apiShape: ProxiedApiShape): string {
  return llmProxyUrlPath(apiShape).replace(/\{(\w+)\}([^/]*)/g, (_, name: string, rest: string) =>
    rest ? `:${name}{[^/]+${rest}}` : `:${name}`,
  );
}

/** Path and query the proxy appends to the upstream's base URL to call `modelId`. */
export function llmProxyUpstreamPath(apiShape: ProxiedApiShape, modelId: string): string {
  const { sdkPath, upstreamQuery }: LlmProxyRoute = LLM_PROXY_ROUTES[apiShape];
  const path = sdkPath.replace("{model}", () => encodeURIComponent(modelId));
  return upstreamQuery ? `${path}?${upstreamQuery}` : path;
}
