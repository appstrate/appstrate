// SPDX-License-Identifier: Apache-2.0

/**
 * How the model requests of a loop that runs in a host process leave it, on its own
 * `ModelRuntime`:
 *
 * - a transport (`fetch`): the platform app re-entered in process for the llm-proxy, so the
 *   request never opens a socket an HTTP proxy of the environment could see;
 * - the subscription credential of the moment on every request; on an HTTP 401 one renewal and
 *   one replay; a credential that cannot be had now answered as a retryable failure, a dead one
 *   as a final one;
 * - two stream bounds: time to the provider's response, and silence between two chunks of its
 *   body once it streams.
 *
 * Failures are worded as HTTP answers (`502 …`, `504 …`): Pi's retry policy reads only the text.
 */

import { modelErrorReason } from "@appstrate/core/model-error";
import { readExhaustedQuota } from "@appstrate/core/model-quota";
import { ZERO_MODEL_COST } from "./model-compat.ts";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Model,
  type ModelRuntime,
  type Transport,
} from "./pi-sdk.ts";
import { untilAborted } from "./until-aborted.ts";

/**
 * The transport of a hosted loop's model requests: HTTP, which the injected transport and bounds
 * of {@link routeModelRequests} see. Pi's `"auto"` would open a
 * WebSocket first for some providers (`openai-codex-responses`), past both.
 */
export const PLATFORM_MODEL_TRANSPORT: Transport = "sse";

/** The credential of a subscription's model requests. */
export interface ModelRequestAuth {
  /** The credential for the next request. */
  current(): Promise<string>;
  /** A new credential, after the provider refused the last one with HTTP 401. */
  renewed(): Promise<string>;
  /** Whether a failure of {@link current} or {@link renewed} means the credential is dead. */
  isDead(error: unknown): boolean;
}

/** The two bounds of a model stream. */
export interface ModelStreamBounds {
  /** From the request to the provider's response headers. */
  firstResponseMs: number;
  /** Between two chunks of the provider's response body. */
  idleMs: number;
}

/**
 * How the model requests of a loop this process hosts reach a subscription's provider: a run's
 * and a chat turn's alike. The token is read on each request, so a loop that outlives it goes on.
 */
export interface SubscriptionModelRequests {
  fetch: typeof fetch;
  auth: ModelRequestAuth;
  bounds: ModelStreamBounds;
}

/** A subscription token as the platform's token endpoint answers it. */
export interface ModelToken {
  accessToken: string;
  /** Epoch ms; `null` when unknown. */
  expiresAt: number | null;
}

/**
 * How long a subscription token read from the platform is reused before it is read again. A token
 * another run or the chat rotated reaches every holder within this interval, so none of them
 * answers the provider's 401 for it with a refresh that spends the rotated refresh token.
 */
export const OAUTH_TOKEN_REREAD_MS = 30_000;

/**
 * The credential of a subscription's model requests. A token read is reused for
 * {@link OAUTH_TOKEN_REREAD_MS} while it has a known, unexpired expiry, then read again: the read
 * refreshes a token near its expiry, and picks up one another holder rotated. After a 401 the
 * token is refreshed outright, with no comparison against the stored one first.
 *
 * Concurrent reads share one read, and a read joins a refresh under way, whose token is newer. A
 * refresh never joins a read: that read may answer the very token the provider just refused.
 */
export function tokenRequestAuth(source: {
  read(): Promise<ModelToken>;
  refresh(): Promise<ModelToken>;
  isDead(error: unknown): boolean;
  /** Told of a dead credential, whichever request met it. */
  onDead?(error: unknown): void;
  now?: () => number;
}): ModelRequestAuth {
  const now = source.now ?? Date.now;
  let held: { token: ModelToken; askedAt: number; order: number } | undefined;
  let asked = 0;
  let reading: { pending: Promise<ModelToken>; order: number } | undefined;
  let refreshing: { pending: Promise<ModelToken>; order: number } | undefined;
  const ask = (fetchToken: () => Promise<ModelToken>, clear: () => void) => ({
    pending: fetchToken().finally(clear),
    order: ++asked,
  });
  const settle = async (request: { pending: Promise<ModelToken>; order: number }) => {
    const askedAt = now();
    try {
      const token = await request.pending;
      // An answer asked before the one held (a read a refresh overtook) never replaces it.
      if (!held || request.order >= held.order) held = { token, askedAt, order: request.order };
      return token.accessToken;
    } catch (err) {
      held = undefined;
      if (source.isDead(err)) source.onDead?.(err);
      throw err;
    }
  };
  const fresh = (entry: { token: ModelToken; askedAt: number }) => {
    const at = now();
    return (
      at - entry.askedAt < OAUTH_TOKEN_REREAD_MS &&
      entry.token.expiresAt !== null &&
      entry.token.expiresAt > at
    );
  };
  return {
    current: async () => {
      if (held && fresh(held)) return held.token.accessToken;
      return settle(
        refreshing ??
          (reading ??= ask(
            () => source.read(),
            () => {
              reading = undefined;
            },
          )),
      );
    },
    renewed: async () => {
      held = undefined;
      return settle(
        (refreshing ??= ask(
          () => source.refresh(),
          () => {
            refreshing = undefined;
          },
        )),
      );
    },
    isDead: source.isDead,
  };
}

export interface ModelRequestRoute {
  /** Transport of every request. Absent: the global `fetch`. */
  fetch?: typeof fetch;
  /** The credential of every request. Absent: the key the session registered. */
  auth?: ModelRequestAuth;
  bounds?: ModelStreamBounds;
}

// The answers to these failures: a 502 and a 504 are retried, a 401 is not.
const UNAVAILABLE = "502 OAuth token resolution failed";
const DEAD = "401 OAuth connection needs reconnection";
const ABORTED = "Request was aborted";
const noResponse = (ms: number) => `502 LLM request failed: no response within ${ms}ms`;
const silent = (ms: number) => `504 LLM stream idle for ${ms}ms`;

/** `transport`, telling `chunk` of its response's headers and of each chunk of its body. */
function counting(transport: typeof fetch, chunk: () => void): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const response = await transport(input, init);
    chunk();
    if (!response.body) return response;
    return new Response(
      response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(bytes, controller) {
            chunk();
            controller.enqueue(bytes);
          },
        }),
      ),
      { status: response.status, statusText: response.statusText, headers: response.headers },
    );
  }) as typeof fetch;
}

/** Route every model request of `runtime` as `route` says. */
export function routeModelRequests(runtime: ModelRuntime, route: ModelRequestRoute): void {
  const next = runtime.streamSimple.bind(runtime);
  const transport = route.fetch ? { fetch: route.fetch } : {};
  const { auth, bounds } = route;
  if (!auth && !bounds) {
    runtime.streamSimple = (model, context, options) =>
      next(model, context, { ...options, ...transport });
    return;
  }
  runtime.streamSimple = (model, context, options) => {
    const outer = createAssistantMessageEventStream();
    const startedAt = Date.now();
    const signal = options?.signal;
    const fail = (text: string, partial?: AssistantMessage) => {
      const message = errorMessage(model, text, startedAt, signal?.aborted === true, partial);
      outer.push({ type: "error", reason: message.stopReason, error: message } as never);
      outer.end(message);
    };

    /** Forward one request; a 401 a replay may answer is returned unsent instead. */
    const attempt = async (
      apiKey: string | undefined,
      replayable: boolean,
    ): Promise<AssistantMessageEvent[] | null> => {
      let status: number | undefined;
      // A bound that expires cuts the request and names the failure; the request's own end is
      // then ignored.
      const cut = new AbortController();
      let expired: string | undefined;
      let wake: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const arm = (ms: number, text: string) => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          expired = text;
          cut.abort();
          wake?.();
        }, ms);
      };
      if (bounds) arm(bounds.firstResponseMs, noResponse(bounds.firstResponseMs));
      // The idle bound counts the provider's bytes, not what Pi makes of them: a
      // keep-alive or an event Pi does not surface keeps a long reasoning alive.
      const responded = () => {
        if (bounds) arm(bounds.idleMs, silent(bounds.idleMs));
      };
      const attemptTransport = bounds
        ? { fetch: counting(route.fetch ?? fetch, responded) }
        : transport;

      const inner = next(model, context, {
        ...options,
        ...attemptTransport,
        ...(apiKey !== undefined ? { apiKey } : {}),
        signal: signal ? AbortSignal.any([signal, cut.signal]) : cut.signal,
        onResponse: async (response, responseModel) => {
          status = response.status;
          await options?.onResponse?.(response, responseModel);
        },
      });
      const events = inner[Symbol.asyncIterator]();
      // Held until the request is known not to be replayed, so a replay emits one start.
      const held: AssistantMessageEvent[] = [];
      let forwarding = false;
      let result: AssistantMessage | undefined;
      // Pi's live response so far: what a cut request has already been billed for.
      let partial: AssistantMessage | undefined;
      try {
        for (;;) {
          const step = await new Promise<IteratorResult<AssistantMessageEvent> | null>(
            (resolve) => {
              wake = () => resolve(null);
              if (expired) resolve(null);
              else void events.next().then(resolve);
            },
          );
          if (expired || !step) {
            if (!forwarding) for (const early of held) outer.push(early);
            fail(expired ?? silent(bounds?.idleMs ?? 0), partial);
            return null;
          }
          if (step.done) break;
          const event = step.value;
          partial =
            "partial" in event
              ? event.partial
              : event.type === "done"
                ? event.message
                : event.type === "error"
                  ? event.error
                  : partial;
          if (!forwarding) {
            if (event.type === "start") {
              held.push(event);
              continue;
            }
            if (event.type === "error" && status === 401 && replayable) return [...held, event];
            forwarding = true;
            for (const early of held) outer.push(early);
          }
          outer.push(event);
          if (event.type === "done") result = event.message;
          else if (event.type === "error") result = event.error;
        }
      } finally {
        clearTimeout(timer);
      }
      outer.end(result ?? (await inner.result()));
      return null;
    };

    void (async () => {
      if (!auth) {
        await attempt(undefined, false);
        return;
      }
      let apiKey: string;
      try {
        // A refresh can take seconds: a run stopped meanwhile does not wait for it.
        apiKey = await untilAborted(auth.current(), signal);
      } catch (err) {
        if (signal?.aborted) return fail(ABORTED);
        return fail(auth.isDead(err) ? DEAD : UNAVAILABLE);
      }
      const refused = await attempt(apiKey, true);
      if (!refused) return;
      try {
        apiKey = await untilAborted(auth.renewed(), signal);
      } catch (err) {
        if (signal?.aborted) return fail(ABORTED);
        if (auth.isDead(err)) return fail(DEAD);
        // Any other renewal failure leaves the provider's own 401 standing.
        for (const event of refused) outer.push(event);
        const last = refused[refused.length - 1];
        outer.end(last?.type === "error" ? last.error : undefined);
        return;
      }
      await attempt(apiKey, false);
    })().catch((err: unknown) => fail(err instanceof Error ? err.message : String(err)));
    return outer;
  };
}

/** The failure of a request, keeping what `partial` already holds (its usage, its content). */
function errorMessage(
  model: Model<Api>,
  text: string,
  timestamp: number,
  aborted: boolean,
  partial: AssistantMessage | undefined,
): AssistantMessage {
  const base: AssistantMessage = partial
    ? structuredClone(partial)
    : {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { ...ZERO_MODEL_COST, total: 0 },
        },
        stopReason: "error",
        timestamp,
      };
  return { ...base, stopReason: aborted ? "aborted" : "error", errorMessage: text };
}

/**
 * `text` with the wait of an exhausted quota, in Pi's own words for it. ChatGPT's wire drops the
 * status from its texts, so the words "retry delay" would make Pi retry them: its own sentence
 * takes the wait at its end, and any other text (an edge's page, an empty body) is left as it is.
 */
function withRefusedWait(text: string, seconds: number, api: Api): string {
  if (api !== "openai-codex-responses") {
    return `Server requested ${seconds}s retry delay (max: 60s). ${text}`;
  }
  // Four digits: Pi and `classifyModelError` read a bare 429 or 500 as an HTTP status.
  const minutes = String(Math.ceil(seconds / 60)).padStart(4, "0");
  const told = text.replace(/(?: Try again in ~\d+ min\.)?$/, ` Try again in ~${minutes} min.`);
  return modelErrorReason(told) ? told : text;
}

/**
 * `next`, whose failures also tell an exhausted quota that only the reply's headers told: a
 * failure leaves the loop as its text alone, which `modelErrorReason` reads. A 402 is told by its
 * status.
 */
export function tellingExhaustedQuota(
  next: ModelRuntime["streamSimple"],
): ModelRuntime["streamSimple"] {
  return (model, context, options) => {
    let waitSeconds: number | undefined;
    const inner = next(model, context, {
      ...options,
      onResponse: async (response, responseModel) => {
        const now = Date.now();
        const headers = new Headers(response.headers);
        const quota =
          response.status === 429 &&
          readExhaustedQuota({ status: 429, headers, body: undefined }, now);
        waitSeconds = quota ? Math.ceil((quota.until - now) / 1000) : undefined;
        await options?.onResponse?.(response, responseModel);
      },
    });
    const outer = createAssistantMessageEventStream();
    void (async () => {
      for await (const event of inner) {
        if (event.type === "error" && event.reason === "error" && waitSeconds !== undefined) {
          const text = event.error.errorMessage ?? "";
          // In place: the session's meter knows a request by its message object.
          if (!modelErrorReason(text)) {
            event.error.errorMessage = withRefusedWait(text, waitSeconds, model.api);
          }
        }
        outer.push(event);
      }
      outer.end(await inner.result());
    })();
    return outer;
  };
}
