// SPDX-License-Identifier: Apache-2.0

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { classifyModelError, describeModelFailure } from "@appstrate/core/model-error";
import { syntheticAliasErrorBody } from "@appstrate/core/model-swap";
import { MODEL_API_SHAPES } from "@appstrate/core/sidecar-types";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { buildPiModel } from "../src/pi-model.ts";
import {
  OAUTH_TOKEN_REREAD_MS,
  routeModelRequests,
  tellingExhaustedQuota,
  tokenRequestAuth,
  type ModelRequestRoute,
  type ModelToken,
} from "../src/model-requests.ts";
import {
  LLM_PROXY_ROUTES,
  llmProxyClientTarget,
  type ProxiedApiShape,
} from "../src/llm-proxy-routes.ts";
import type { ModelRuntime } from "../src/pi-sdk.ts";
import { runAgainstStub } from "./helpers.ts";

const context = {
  systemPrompt: "sys",
  messages: [{ role: "user" as const, content: "hi", timestamp: 0 }],
};

function routed(route: ModelRequestRoute): ModelRuntime {
  const runtime = { streamSimple } as unknown as ModelRuntime;
  routeModelRequests(runtime, route);
  return runtime;
}

const model = (apiShape: string, baseUrl: string) =>
  buildPiModel({ id: "m", apiShape, dialect: null, baseUrl });

describe("the transport of a model request", () => {
  // Every shape the run llm-proxy serves must honour it: a request that fell back to the global
  // fetch would open a socket to the in-process origin, through any HTTP proxy of the host.
  for (const shape of Object.keys(LLM_PROXY_ROUTES) as ProxiedApiShape[]) {
    it(`carries a ${shape} request`, async () => {
      const seen: string[] = [];
      const transport = (async (input: string | URL | Request) => {
        seen.push(input instanceof Request ? input.url : String(input));
        return Response.json({ error: { message: "refused" } }, { status: 400 });
      }) as typeof fetch;
      const runtime = routed({ fetch: transport });
      const { baseUrl: base } = llmProxyClientTarget("http://platform.invalid", {
        id: "preset",
        modelId: "m",
        apiShape: shape,
      })!;
      await runtime.streamSimple(model(shape, base), context, { apiKey: "proxy" }).result();
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((url) => url.startsWith(`${base}/`))).toBe(true);
    });
  }
});

describe("the bounds of a subscription stream", () => {
  let server: ReturnType<typeof Bun.serve>;
  const frame = (content: string) =>
    `data: ${JSON.stringify({
      id: "c",
      object: "chat.completion.chunk",
      created: 0,
      model: "m",
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
    })}\n\n`;
  const done = `data: ${JSON.stringify({
    id: "c",
    object: "chat.completion.chunk",
    created: 0,
    model: "m",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  })}\n\ndata: [DONE]\n\n`;
  const sse = (body: ReadableStream) =>
    new Response(body, { headers: { "content-type": "text/event-stream" } });

  let hits = 0;

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        hits++;
        const path = new URL(req.url).pathname;
        const encoder = new TextEncoder();
        if (path.startsWith("/anthropic-stalls/")) {
          // The usage is reported first; nothing follows.
          const start = {
            type: "message_start",
            message: {
              id: "msg_1",
              type: "message",
              role: "assistant",
              model: "m",
              content: [],
              stop_reason: null,
              usage: { input_tokens: 1000, output_tokens: 1 },
            },
          };
          return sse(
            new ReadableStream({
              start(controller) {
                controller.enqueue(
                  encoder.encode(`event: message_start\ndata: ${JSON.stringify(start)}\n\n`),
                );
              },
            }),
          );
        }
        if (path.startsWith("/pings/")) {
          // A long reasoning: keep-alives only, past the idle bound, then the answer.
          return sse(
            new ReadableStream({
              async start(controller) {
                for (let i = 0; i < 6; i++) {
                  controller.enqueue(encoder.encode(": ping\n\n"));
                  await Bun.sleep(80);
                }
                controller.enqueue(encoder.encode(frame("done")));
                controller.enqueue(encoder.encode(done));
                controller.close();
              },
            }),
          );
        }
        if (path.startsWith("/silent/")) {
          return new Promise<Response>((resolve) =>
            req.signal.addEventListener("abort", () => resolve(new Response(null))),
          );
        }
        if (path.startsWith("/stalls/")) {
          return sse(
            new ReadableStream({
              start(controller) {
                controller.enqueue(encoder.encode(frame("Hel")));
              },
            }),
          );
        }
        // Steady: one event every 80 ms, past the first-response bound in total.
        return sse(
          new ReadableStream({
            async start(controller) {
              for (const part of ["a", "b", "c", "d", "e"]) {
                controller.enqueue(encoder.encode(frame(part)));
                await Bun.sleep(80);
              }
              controller.enqueue(encoder.encode(done));
              controller.close();
            },
          }),
        );
      },
    });
  });

  afterAll(() => server.stop(true));

  const auth = { current: async () => "tok", renewed: async () => "tok", isDead: () => false };
  const bounds = { firstResponseMs: 200, idleMs: 200 };
  const call = (path: string, apiShape = "openai-completions") =>
    routed({ auth, bounds })
      .streamSimple(model(apiShape, `http://127.0.0.1:${server.port}/${path}/v1`), context, {})
      .result();

  it("ends a request whose provider never answers, as a failure Pi retries", async () => {
    const startedAt = Date.now();
    const result = await call("silent");
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toBe("502 LLM request failed: no response within 200ms");
    expect(isRetryableAssistantError(result)).toBe(true);
  });

  it("ends a stream that falls silent once it has started, as a failure Pi retries", async () => {
    const startedAt = Date.now();
    const result = await call("stalls");
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toBe("504 LLM stream idle for 200ms");
    expect(isRetryableAssistantError(result)).toBe(true);
  });

  it("keeps the usage a stream reported before it fell silent", async () => {
    const result = await call("anthropic-stalls", "anthropic-messages");
    expect(result.errorMessage).toBe("504 LLM stream idle for 200ms");
    expect(result.usage.input).toBe(1000);
    expect(isRetryableAssistantError(result)).toBe(true);
  });

  it("counts the provider's bytes, so keep-alives keep a long reasoning alive", async () => {
    const result = await call("pings");
    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual([{ type: "text", text: "done" }]);
  });

  it("does not wait for a credential once the run is stopped, and sends nothing", async () => {
    const before = hits;
    const stop = new AbortController();
    const stuck = {
      current: () => new Promise<string>(() => {}),
      renewed: async () => "tok",
      isDead: () => false,
    };
    const startedAt = Date.now();
    setTimeout(() => stop.abort(), 50);
    const result = await routed({ auth: stuck, bounds })
      .streamSimple(
        model("openai-completions", `http://127.0.0.1:${server.port}/steady/v1`),
        context,
        { signal: stop.signal },
      )
      .result();
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(result.stopReason).toBe("aborted");
    expect(hits).toBe(before);
  });

  it("lets a stream that keeps talking run past the first-response bound", async () => {
    const result = await call("steady");
    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual([{ type: "text", text: "abcde" }]);
  });
});

describe("the credential of a subscription's requests", () => {
  function source(now: { at: number }) {
    const calls = { read: 0, refresh: 0 };
    let stored = "tok-1";
    const token = (accessToken: string): ModelToken => ({
      accessToken,
      expiresAt: now.at + 3_600_000,
    });
    return {
      calls,
      rotate: (next: string) => {
        stored = next;
      },
      auth: (read = async () => token(stored)) =>
        tokenRequestAuth({
          read: async () => {
            calls.read++;
            return read();
          },
          refresh: async () => {
            calls.refresh++;
            stored = `refreshed-${calls.refresh}`;
            return token(stored);
          },
          isDead: () => false,
          now: () => now.at,
        }),
    };
  }

  it("reads the token again once the sidecar's reread interval has passed", async () => {
    const now = { at: 1_000_000 };
    const s = source(now);
    const auth = s.auth();
    expect(await auth.current()).toBe("tok-1");
    // Another holder rotates the credential: this run sees it at its next read, with no 401.
    s.rotate("tok-2");
    now.at += OAUTH_TOKEN_REREAD_MS - 1;
    expect(await auth.current()).toBe("tok-1");
    now.at += 1;
    expect(await auth.current()).toBe("tok-2");
    expect(s.calls).toEqual({ read: 2, refresh: 0 });
  });

  it("refreshes outright after a 401, as the sidecar's forceRefresh does", async () => {
    const now = { at: 1_000_000 };
    const s = source(now);
    const auth = s.auth();
    await auth.current();
    expect(await auth.renewed()).toBe("refreshed-1");
    expect(await auth.current()).toBe("refreshed-1");
    expect(s.calls).toEqual({ read: 1, refresh: 1 });
  });

  it("never answers a refresh with a read still under way", async () => {
    const now = { at: 1_000_000 };
    const s = source(now);
    let answer: ((token: ModelToken) => void) | undefined;
    const auth = s.auth(
      () =>
        new Promise<ModelToken>((resolve) => {
          answer = resolve;
        }),
    );
    const reading = auth.current();
    const renewing = auth.renewed();
    answer!({ accessToken: "refused", expiresAt: now.at + 3_600_000 });
    expect(await reading).toBe("refused");
    expect(await renewing).toBe("refreshed-1");
    // The read that the refresh overtook does not replace the refreshed token.
    expect(await auth.current()).toBe("refreshed-1");
    expect(s.calls).toEqual({ read: 1, refresh: 1 });
  });
});

describe("an exhausted quota that only the headers tell", () => {
  /** What an exhausted Claude subscription answers. */
  const CLAUDE_HEADERS = {
    "retry-after": "97879",
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-representative-claim": "seven_day",
    "x-should-retry": "true",
  };
  const CLAUDE_BODY = {
    type: "error",
    error: { type: "rate_limit_error", message: "Try again later." },
    request_id: "req_1",
  };
  const refusal = (
    body: unknown = CLAUDE_BODY,
    { status = 429, headers = CLAUDE_HEADERS as Record<string, string> } = {},
  ) => Response.json(body, { status, headers });

  const claim = (part: object) => Buffer.from(JSON.stringify(part)).toString("base64url");
  // Pi reads the ChatGPT account from the token.
  const apiKey = `${claim({})}.${claim({ "https://api.openai.com/auth": { chatgpt_account_id: "a" } })}.s`;

  /** The failure of one request, as Pi words it and as told. */
  async function failures(apiShape: string, respond: () => Response) {
    const send = async (stream: typeof streamSimple) => {
      const fetch = (async () => respond()) as unknown as typeof globalThis.fetch;
      const failed = await stream(model(apiShape, "http://127.0.0.1:1"), context, {
        apiKey,
        fetch,
        transport: "sse",
      }).result();
      const text = failed.errorMessage!;
      const { reason, ...failure } = describeModelFailure(text);
      expect(classifyModelError({ message: text }).reason).toBe(reason);
      return { text, reason, failure, retried: isRetryableAssistantError(failed) };
    };
    return {
      before: await send(streamSimple),
      after: await send(tellingExhaustedQuota(streamSimple)),
    };
  }

  const WAIT = "Server requested 97879s retry delay (max: 60s). ";
  const OPENAI = { error: { message: "Slow down.", code: "rate_limit_exceeded" } };

  it.each<[string, string, () => Response, (text: string) => string]>([
    ["Claude", "anthropic-messages", () => refusal(), (text) => WAIT + text],
    ["Chat Completions", "openai-completions", () => refusal(OPENAI), (text) => WAIT + text],
    ["Responses", "openai-responses", () => refusal(OPENAI), (text) => WAIT + text],
    ["Mistral", "mistral-conversations", () => refusal(OPENAI), (text) => WAIT + text],
    [
      "an alias, whose body names nothing",
      "anthropic-messages",
      () =>
        refusal(JSON.parse(syntheticAliasErrorBody({ alias: "house", real: "m" }, 429)), {
          headers: { "retry-after": "97879" },
        }),
      (text) => WAIT + text,
    ],
    [
      // Pi would retry a text that holds "retry delay", which it does not do of this one.
      "ChatGPT, with no reset in its body",
      "openai-codex-responses",
      () => refusal({ error: { type: "usage_limit_reached", plan_type: "plus" } }),
      (text) => `${text} Try again in ~1632 min.`,
    ],
  ])("is told in the failure's text, all else unchanged: %s", async (_, shape, respond, told) => {
    const { before, after } = await failures(shape, respond);
    expect(before.reason).toBeUndefined();
    expect(after).toEqual({ ...before, reason: "quota_exhausted", text: told(before.text) });
  });

  const BODIES: Array<[string, () => Response]> = [
    ["an empty body", () => new Response("", { status: 429, headers: CLAUDE_HEADERS })],
    [
      "an empty body and a status text",
      () =>
        new Response("", { status: 429, statusText: "Too Many Requests", headers: CLAUDE_HEADERS }),
    ],
    [
      "an HTML page",
      () => new Response("<html>Slow down.</html>", { status: 429, headers: CLAUDE_HEADERS }),
    ],
    ["a JSON error", () => refusal(OPENAI)],
    ["another JSON body", () => refusal({ detail: "Slow down." })],
  ];
  it.each(MODEL_API_SHAPES.flatMap((shape) => BODIES.map((body) => [shape, ...body] as const)))(
    "never changes Pi's retry verdict nor the category: %s, %s",
    async (shape, body, respond) => {
      const { before, after } = await failures(shape, respond);
      const { text, reason, ...rest } = after;
      expect({ ...before, ...rest }).toEqual(before);
      // Pi hands over no header of a Google refusal, and drops the status of a ChatGPT one.
      const told =
        shape === "openai-codex-responses"
          ? body === "a JSON error"
          : shape !== "google-generative-ai";
      expect(reason).toBe(told ? "quota_exhausted" : undefined);
      if (!told) expect(text).toBe(before.text);
    },
  );

  it.each([401, 429, 500])("never reads ChatGPT's wait of %i minutes as a status", async (min) => {
    const headers = { "retry-after": String(min * 60) };
    const { before, after } = await failures("openai-codex-responses", () =>
      refusal(OPENAI, { headers }),
    );
    expect(after).toEqual({ ...before, reason: "quota_exhausted", text: after.text });
    expect(after.text).toBe(`${before.text} Try again in ~0${min} min.`);
  });

  it.each<[string, string, () => Response]>([
    [
      "a quota the text names",
      "openai-completions",
      () => refusal({ error: { message: "No.", code: "insufficient_quota" } }),
    ],
    [
      "ChatGPT's own reset",
      "openai-codex-responses",
      () =>
        refusal({
          error: { type: "usage_limit_reached", resets_at: Math.floor(Date.now() / 1000) + 7200 },
        }),
    ],
    [
      "a throttle",
      "anthropic-messages",
      () => refusal(CLAUDE_BODY, { headers: { "retry-after": "60" } }),
    ],
    ["an outage", "anthropic-messages", () => refusal(CLAUDE_BODY, { status: 503 })],
    [
      "a 402, which names no wait",
      "openai-codex-responses",
      () => refusal({ detail: "No credit." }, { status: 402, headers: {} }),
    ],
  ])("leaves the text of %s", async (_, shape, respond) => {
    const { before, after } = await failures(shape, respond);
    expect(after).toEqual(before);
  });

  it.each<[string, (fetch: typeof globalThis.fetch) => ModelRequestRoute | undefined]>([
    ["a loop that sends its requests itself", () => undefined],
    ["a loop on the llm-proxy", (fetch) => ({ fetch })],
    [
      "a loop on a subscription",
      (fetch) => ({
        fetch,
        auth: { current: async () => "tok", renewed: async () => "tok", isDead: () => false },
        bounds: { firstResponseMs: 5_000, idleMs: 5_000 },
      }),
    ],
  ])("reaches the end of a run: %s", async (_, route) => {
    const modelRequests = route(globalThis.fetch);
    const { requests, sink } = await runAgainstStub({
      model: (origin) => model("anthropic-messages", origin),
      respond: () => refusal(),
      runner: { modelRetry: false, ...(modelRequests ? { modelRequests } : {}) },
    });
    expect(requests).toHaveLength(1);
    const { message } = sink.finalized!.error!;
    expect(message).toStartWith(`${WAIT}429 {"type":"error"`);
    expect(describeModelFailure(message)).toMatchObject({
      category: "rate_limited",
      status: 429,
      requestId: "req_1",
      reason: "quota_exhausted",
    });
  });
});
