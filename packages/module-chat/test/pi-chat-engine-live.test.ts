// SPDX-License-Identifier: Apache-2.0

/**
 * The suite that drives `runPiChat` for real.
 *
 * Every other chat suite injects a scripted engine so a turn never opens a Pi
 * session against a provider. Here a local stub plays BOTH servers the engine
 * talks to (the platform MCP endpoint it opens itself, and the llm-proxy the
 * proxy binding points it at), so a genuine `@earendil-works/pi-coding-agent`
 * session runs end to end with no network and no provider key.
 *
 * What it asserts is what only a real session can show:
 *   - the transcript entries a turn hands its sink, and the `turn_end` step closing it,
 *   - `before_provider_headers` replacing `Authorization` on the provider
 *     request, with the inert `proxy` runtime key never reaching the wire,
 *   - a proxy-bound turn recording NO inline usage (llm-proxy owns metering,
 *     so an inline row would double-bill), an inline binding recording one row
 *     that counts every provider request,
 *   - the concurrency slot released once the turn ends.
 *
 * It is NOT a second copy of the driver's unit tests, and it does not assert
 * pi-ai's own request shape — that is the SDK's contract, not ours.
 */

import { describe, it, expect, afterAll, afterEach, mock, spyOn } from "bun:test";
import type { TranscriptEntry, TranscriptEntryBody } from "@appstrate/core/transcript";
import {
  CHAT_FINAL_STEP_SYSTEM_PROMPT,
  CHAT_MAX_STEPS,
  CHAT_TOOL_STEP_BUDGET,
} from "@appstrate/core/chat-turn-metadata";
import type { ChatUsageRecord } from "@appstrate/core/chat-contract";
import {
  createPiOAuthModelBinding,
  createPiProxyModelBinding,
} from "@appstrate/runner-pi/model-binding";
import { acquirePiChatSlot } from "../src/pi-chat/concurrency.ts";
import { runPiChat, type PiChatInput } from "../src/pi-chat/engine.ts";
import { buildPlatformMcpTools } from "../src/pi-chat/mcp-tools.ts";
import type { TurnSpaces } from "../src/pi-chat/turn-spaces.ts";
import type { AgentRun } from "../src/run-reconcile.ts";
import { shownAnswerOf } from "../src/ui/run-events.ts";
import {
  CONNECTION_RESOLUTION_WARNING_CODES,
  RUN_LAUNCH_WARNING_CODES,
} from "@appstrate/core/integration";
import { openTurnLargeResults } from "../src/pi-chat/large-results.ts";
import { createLargeResultStore, largeResults } from "@appstrate/runner-pi/large-result";
import { logger } from "../src/logger.ts";
import { loadPiCodingAgentSdk, tokenRequestAuth, type ExtensionAPI } from "@appstrate/runner-pi";
import { getPiModel, piModelDialect } from "@appstrate/runner-pi/pi-model";
import type { OrgModel } from "../src/llm.ts";
import { inertTurnSpaces } from "./turn-spaces.ts";
import { subscriptionRequests } from "./subscription-requests.ts";
import {
  parseMcpPost,
  serveDualEraPost,
  type AppstrateRequestExtra,
  type AppstrateToolDefinition,
} from "@appstrate/mcp-transport";
import { TOOL_PRESENTATION_META_KEY } from "@appstrate/core/mcp-presentation";
import { modernMcpHandler } from "@appstrate/mcp-transport/testing";
import { requestOf } from "./turn-fixture.ts";
import { holdTimers } from "../../runner-pi/test/helpers.ts";
import { wireResponse } from "../../runner-pi/test/wire-answers.ts";
import { GEMINI_4, GEMINI_API, type GeminiContent } from "../../runner-pi/test/gemini-request.ts";

const ANSWER = "Bonjour le monde";

const LIVE_ORGANIZATION = inertTurnSpaces([
  { id: "spc_live", name: "Live", role: "admin", permissions: [] },
]);
/** Distinct from the preset id, so a label defaulted to the id is caught. */
const LIVE_MODEL_LABEL = "Live Preset (display)";

interface Capture {
  /** Authorization header seen on each provider request. */
  authHeaders: string[];
  /** Raw body of each provider request. */
  bodies: string[];
}

/**
 * When set, the stub blocks on this before answering `server/discover`: a platform MCP whose
 * handshake never completes. Module-level, so `mcpResponse` awaits it on EVERY handshake; cleared
 * in `afterEach` because a timed-out test body never reaches its own `finally`, and a gate left
 * pending would hang every later turn in this file.
 */
let mcpConnectGate: Promise<void> | null = null;

/** What the stub's handshake advertises (reset in `afterEach`), and how often it ran. */
interface StubSurface {
  instructions?: string;
  tools: AppstrateToolDefinition["descriptor"][];
  /** Drive one actual provider tool call on the Responses wire and answer it via MCP. */
  call?: { name: string; arguments: Record<string, unknown>; steps: number; result: unknown };
  /** Served by the platform's own endpoint (`serveDualEraPost`), which streams a call's progress. */
  streams?: true;
}
const EMPTY_SURFACE: StubSurface = { tools: [] };
let mcpSurface: StubSurface = EMPTY_SURFACE;
let mcpConnects = 0;
/** `tools/call` requests the stub answered. Reset in `afterEach`. */
let mcpToolCalls = 0;
/** `tools/list` requests the stub answered. */
let mcpToolLists = 0;
/**
 * When set, answers every `tools/call` of the stub by tool name and arguments, in place of
 * `mcpSurface.call`. Reset in `afterEach`.
 */
let mcpAnswer:
  ((name: string, args: Record<string, unknown>, extra: AppstrateRequestExtra) => unknown) | null =
  null;

/** A tool call the provider stub sends the model's way. */
interface ConnectorCall {
  id: string;
  name: string;
  arguments: string;
}
/** Several calls of one message, after the text it opens on, if any. */
interface ScriptedCalls {
  text?: string;
  calls: ConnectorCall[];
}
/**
 * When set, decides the tool calls (or none: the answer text) of provider request `step` from that
 * request's raw body, in place of `mcpSurface.call`. Reset in `afterEach`.
 */
let providerScript:
  ((step: number, body: string) => ConnectorCall | ScriptedCalls | undefined) | null = null;

/**
 * The platform MCP endpoint, serving {@link mcpSurface}. The engine THROWS if its handshake
 * fails, so it is not optional: the empty surface is the "module present, zero tools" shape.
 */
async function mcpResponse(req: Request): Promise<Response> {
  if (req.headers.get("mcp-method") === "server/discover") {
    mcpConnects++;
    if (mcpConnectGate) await mcpConnectGate;
  }
  if (req.headers.get("mcp-method") === "tools/list") mcpToolLists++;
  const { instructions, tools, call, streams } = mcpSurface;
  const served: AppstrateToolDefinition[] = tools.map((descriptor) => ({
    descriptor,
    handler: async (args, extra) => {
      mcpToolCalls++;
      if (mcpAnswer) {
        return mcpAnswer(descriptor.name, args, extra) as Awaited<
          ReturnType<AppstrateToolDefinition["handler"]>
        >;
      }
      return (
        capture.bodies.length === call?.steps
          ? call.result
          : { content: [{ type: "text", text: "Document not ready yet." }] }
      ) as Awaited<ReturnType<AppstrateToolDefinition["handler"]>>;
    },
  }));
  if (!streams) {
    return modernMcpHandler({ ...(instructions ? { instructions } : {}), tools: served })(req);
  }
  const body = await req.arrayBuffer();
  return serveDualEraPost(
    {
      tools: served,
      serverInfo: { name: "stub", version: "1.0.0" },
      options: {},
      request: req,
      body,
      post: parseMcpPost(body),
    },
    { debug: () => {}, warn: () => {} },
  );
}

/** The calls the stub drives on provider request `step`, if it drives any. */
function connectorCalls(step: number): ScriptedCalls | undefined {
  if (providerScript) {
    const scripted = providerScript(step, capture.bodies.at(-1)!);
    return scripted && ("calls" in scripted ? scripted : { calls: [scripted] });
  }
  const call = mcpSurface.call && step <= mcpSurface.call.steps ? mcpSurface.call : undefined;
  return (
    call && {
      calls: [
        {
          id: `call_connector_${step}`,
          name: call.name,
          arguments: JSON.stringify(call.arguments),
        },
      ],
    }
  );
}

/** An OpenAI chat-completions SSE stream: role, text or tool calls, stop + usage. */
function openAiSse(scripted?: ScriptedCalls): Response {
  const chunk = (delta: unknown, extra = "") =>
    `data: {"id":"c1","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":${JSON.stringify(delta)},"finish_reason":null}]${extra}}\n\n`;
  const body = scripted
    ? {
        ...(scripted.text ? { content: scripted.text } : {}),
        tool_calls: scripted.calls.map((call, index) => ({
          index,
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.arguments },
        })),
      }
    : { content: ANSWER };
  const frames =
    chunk({ role: "assistant" }) +
    chunk(body) +
    `data: {"id":"c1","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{},"finish_reason":"${scripted ? "tool_calls" : "stop"}"}],"usage":{"prompt_tokens":12,"completion_tokens":4,"total_tokens":16}}\n\n` +
    `data: [DONE]\n\n`;
  return new Response(frames, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/** An Anthropic Messages SSE stream: its text or tool_use blocks, its stop reason + usage. */
interface AnthropicCompletion {
  input: number;
  output: number;
  cached?: number;
  truncated?: boolean;
  text?: string;
}
let anthropicCompletion: ((request: number) => AnthropicCompletion) | undefined;

function anthropicSse(scripted?: ScriptedCalls): Response {
  const completion = anthropicCompletion?.(capture.bodies.length) ?? { input: 12, output: 4 };
  const text = scripted ? scripted.text : (completion.text ?? ANSWER);
  const blocks = [
    ...(text !== undefined
      ? [{ block: { type: "text", text: "" }, delta: { type: "text_delta", text } }]
      : []),
    ...(scripted?.calls ?? []).map((call) => ({
      block: { type: "tool_use", id: call.id, name: call.name, input: {} },
      delta: { type: "input_json_delta", partial_json: call.arguments },
    })),
  ];
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "m",
        content: [],
        usage: {
          input_tokens: completion.input,
          cache_read_input_tokens: completion.cached ?? 0,
          output_tokens: 0,
        },
      },
    },
    ...blocks.flatMap(({ block, delta }, index) => [
      { type: "content_block_start", index, content_block: block },
      { type: "content_block_delta", index, delta },
      { type: "content_block_stop", index },
    ]),
    {
      type: "message_delta",
      delta: {
        stop_reason: completion.truncated ? "max_tokens" : scripted ? "tool_use" : "end_turn",
      },
      usage: { output_tokens: completion.output },
    },
    { type: "message_stop" },
  ];
  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

const capture: Capture = { authHeaders: [], bodies: [] };

/**
 * When set, the provider stub PARKS the completions request instead of
 * answering it, and reports whether the client end was torn down. That is the
 * only externally visible consequence of the engine's `typedSession.abort()`:
 * a stop unblocks the engine's own await either way, so only the upstream
 * request going away distinguishes "the Pi loop was stopped" from "the Pi loop
 * is still running with nobody listening".
 *
 * Module-level and reset in `afterEach`, for the same reason `mcpConnectGate` is:
 * a parked request left armed would hang every later turn in this file.
 */
let providerPark: {
  /** Called once the completions request has landed (session is constructed). */
  arrived: () => void;
  /** Resolves true if the client aborted, false if the stub gave up waiting. */
  settle: (clientAborted: boolean) => void;
} | null = null;

/** How long the parked request waits for a teardown before reporting none. */
const PARK_GIVE_UP_MS = 3_000;

/** An error the provider stub answers instead of a completion. */
interface ProviderError {
  status: number;
  message: string;
  type: string;
  headers?: Record<string, string>;
}
const AUTH_REFUSAL: ProviderError = {
  status: 401,
  message: "Authentication Fails",
  type: "authentication_error",
};
/**
 * When set, the provider stub answers request `n` (1-based, every API) with the error it returns,
 * and with a completion when it returns none. Reset in `afterEach`.
 */
let providerRefusal: ((body: string, n: number) => ProviderError | undefined) | null = null;

function refused(body: string): Response | undefined {
  const error = providerRefusal?.(body, capture.bodies.length);
  return (
    error &&
    Response.json(
      { error: { message: error.message, type: error.type } },
      { status: error.status, headers: error.headers },
    )
  );
}

/**
 * When set, the provider stub answers request `n` (1-based) with a 200 stream that writes `text`
 * and then fails with `message`, on Chat Completions and Responses. Reset in `afterEach`.
 */
let providerStreamFailure:
  ((body: string, n: number) => { text: string; message: string } | undefined) | null = null;

function failingMidStream(path: string): Response | undefined {
  const failure = providerStreamFailure?.(capture.bodies.at(-1)!, capture.bodies.length);
  if (!failure) return undefined;
  const error = { message: failure.message, type: "invalid_request_error", code: "invalid_file" };
  const events = path.endsWith("/responses")
    ? [
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "message", id: "msg_partial", role: "assistant", content: [] },
        },
        { type: "response.output_text.delta", output_index: 0, delta: failure.text },
        { type: "error", code: error.code, message: error.message },
      ]
    : [
        {
          id: "c1",
          object: "chat.completion.chunk",
          model: "m",
          choices: [{ index: 0, delta: { role: "assistant", content: failure.text } }],
        },
        { error },
      ];
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path.endsWith("/responses")) {
      capture.authHeaders.push(req.headers.get("authorization") ?? "");
      capture.bodies.push(await req.text());
      const refusal = refused(capture.bodies.at(-1)!) ?? failingMidStream(path);
      if (refusal) return refusal;
      const step = capture.bodies.length;
      const scripted = connectorCalls(step);
      const text = scripted ? scripted.text : ANSWER;
      const items = [
        ...(text
          ? [
              {
                type: "message",
                id: `msg_provider_${step}`,
                role: "assistant",
                status: "completed",
                phase: scripted ? "commentary" : "final_answer",
                content: [{ type: "output_text", text, annotations: [] }],
              },
            ]
          : []),
        ...(scripted?.calls ?? []).map((call, at) => ({
          type: "function_call",
          id: `fc_connector_${step}${at ? `_${at}` : ""}`,
          call_id: call.id,
          name: call.name,
          arguments: call.arguments,
        })),
      ];
      const events = [
        ...items.flatMap((item, output_index) => [
          {
            type: "response.output_item.added",
            output_index,
            item: "arguments" in item ? { ...item, arguments: "" } : { ...item, content: [] },
          },
          ...("arguments" in item
            ? [
                {
                  type: "response.function_call_arguments.delta",
                  item_id: item.id,
                  output_index,
                  delta: item.arguments,
                },
              ]
            : []),
          { type: "response.output_item.done", output_index, item },
        ]),
        {
          type: "response.completed",
          response: { id: "resp_1", status: "completed", output: items },
        },
      ];
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (path.endsWith("/chat/completions")) {
      capture.authHeaders.push(req.headers.get("authorization") ?? "");
      capture.bodies.push(await req.text());
      const refusal = refused(capture.bodies.at(-1)!) ?? failingMidStream(path);
      if (refusal) return refusal;
      if (!providerPark) return openAiSse(connectorCalls(capture.bodies.length));
      const park = providerPark;
      park.arrived();
      return new Promise<Response>((resolve) => {
        const giveUp = setTimeout(() => {
          park.settle(false);
          resolve(openAiSse());
        }, PARK_GIVE_UP_MS);
        req.signal.addEventListener("abort", () => {
          clearTimeout(giveUp);
          park.settle(true);
          resolve(new Response(null, { status: 499 }));
        });
      });
    }
    if (path.endsWith("/v1/messages")) {
      capture.authHeaders.push(req.headers.get("authorization") ?? "");
      capture.bodies.push(await req.text());
      const refusal = refused(capture.bodies.at(-1)!);
      if (refusal) return refusal;
      return anthropicSse(connectorCalls(capture.bodies.length));
    }
    if (path.endsWith(":streamGenerateContent")) {
      capture.authHeaders.push(req.headers.get("authorization") ?? "");
      capture.bodies.push(await req.text());
      const step = capture.bodies.length;
      return wireResponse(GEMINI_API, {
        id: String(step),
        ...(connectorCalls(step) ?? { text: ANSWER }),
      });
    }
    if (path.startsWith("/api/mcp/")) return mcpResponse(req);
    return new Response("unexpected: " + path, { status: 404 });
  },
});
const ORIGIN = `http://127.0.0.1:${server.port}`;

afterAll(() => server.stop(true));
afterEach(() => {
  mcpConnectGate = null;
  providerPark = null;
  providerRefusal = null;
  providerStreamFailure = null;
  anthropicCompletion = undefined;
  mcpToolCalls = 0;
  mcpAnswer = null;
  providerScript = null;
  mcpSurface = EMPTY_SURFACE;
});

const MODEL_ERROR_LOG = "chat turn failed on a model error";

/** Run `act` with `logger.warn` / `logger.error` recorded instead of written. */
async function recordingWarnAndError<T>(act: () => Promise<T>) {
  const warn = spyOn(logger, "warn").mockImplementation(() => {});
  const error = spyOn(logger, "error").mockImplementation(() => {});
  try {
    return { result: await act(), warn: [...warn.mock.calls], error: [...error.mock.calls] };
  } finally {
    warn.mockRestore();
    error.mockRestore();
  }
}

function orgModel(): OrgModel {
  return {
    id: "preset_live",
    modelId: "upstream-model-must-stay-behind-proxy",
    apiShape: "openai-completions",
    providerId: "openai",
    pi_provider: "openai",
    pi_dialect: null,
    label: "Live engine test model",
    enabled: true,
    input: ["text"],
    contextWindow: 128_000,
    maxTokens: 4_096,
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  };
}

type UserEntry = Extract<TranscriptEntry, { kind: "message"; role: "user" }>;
type UserPart = UserEntry["parts"][number];

/** A stored user entry: its text, then the files it attaches. */
function userEntry(id: string, text: string, files: UserPart[] = []): UserEntry {
  return {
    id,
    turn_id: "trn_1",
    kind: "message",
    role: "user",
    parts: [{ type: "text", content: text }, ...files],
  };
}

function assistantEntry(id: string, text: string): TranscriptEntry {
  return {
    id,
    turn_id: "trn_1",
    kind: "message",
    role: "assistant",
    parts: [{ type: "text", content: text }],
  };
}

/** Stored history: user and assistant text entries, ids "1", "2", … in order. */
function conversation(...turns: Array<["user" | "assistant", string]>): TranscriptEntry[] {
  return turns.map(([role, text], at) =>
    role === "user" ? userEntry(String(at + 1), text) : assistantEntry(String(at + 1), text),
  );
}

const fileOf = (kind: "image" | "pdf"): UserPart =>
  kind === "image"
    ? { type: "file", uri: "appfile://file_live_image", mime_type: "image/png", name: "pixel.png" }
    : {
        type: "file",
        uri: "appfile://file_live_pdf",
        mime_type: "application/pdf",
        name: "contract.pdf",
      };

/** Drive one real turn and collect the entries it hands its sink. */
async function runTurn(
  mintBearer: () => string,
  abortSignal?: AbortSignal,
  platformFetch?: typeof fetch,
  turn: {
    model?: OrgModel;
    binding?: PiChatInput["modelBinding"];
    generation?: PiChatInput["generation"];
    /** The stored entries before the turn's own: ids "1".."n". */
    history?: TranscriptEntry[];
    /** The turn's user message; its id follows the history's. */
    text?: string;
    /** The ended runs a woken turn answers, in place of a user message. */
    wokenBy?: string;
    files?: UserPart[];
    readAttachment?: PiChatInput["readAttachment"];
    createSession?: PiChatInput["createSession"];
    surfaceKey?: string;
    requestId?: string;
    buildMcpTools?: PiChatInput["buildMcpTools"];
    organization?: TurnSpaces;
    windDownGraceMs?: number;
    deadlineMs?: number;
    /** The packages whose `SKILL.md` the system prompt shows. */
    systemSkills?: string[];
    readsSkills?: boolean;
    inlineRunModel?: PiChatInput["platformMcp"]["inlineRunModel"];
    /** Wraps the sink the turn stores into: a store that fails, a live channel to watch. */
    sink?: (base: PiChatInput["sink"]) => PiChatInput["sink"];
    /** The name its messages record (default `live-model`), and whether the preset is an alias. */
    modelName?: string;
    aliased?: boolean;
  } = {},
) {
  const binding =
    turn.binding ??
    createPiProxyModelBinding({
      model: turn.model ?? orgModel(),
      origin: ORIGIN,
      mintBearer,
    })!;
  const slot = acquirePiChatSlot();
  expect(slot).not.toBeNull();
  // Counted: `release()` is idempotent and the capacity counter is shared with every other
  // suite in this process, so "a slot is available" proves nothing about THIS turn's release.
  let released = 0;
  const countedSlot = {
    release: () => {
      released += 1;
      slot!.release();
    },
  };

  const usage: Omit<ChatUsageRecord, "credentialId">[] = [];
  const history = turn.history ?? [];
  const promptId = String(history.length + 1);
  const prompt: PiChatInput["prompt"] = turn.wokenBy
    ? {
        id: promptId,
        turn_id: "trn_1",
        kind: "step",
        type: "reprompt",
        level: "info",
        data: { text: turn.wokenBy, reason: "runs_ended" },
      }
    : userEntry(promptId, turn.text ?? "dis bonjour", turn.files);
  const entries: TranscriptEntryBody[] = [];
  /** What the sink stored, with the position it answered. */
  const stored: TranscriptEntry[] = [];
  // The slot lives in module-global state SHARED with every other test file in
  // this process. A throw between acquire and the turn's end would leave `active`
  // permanently incremented and silently skew the capacity suites, so the
  // release is structural rather than trusted to the happy path.
  try {
    const outcome = await runPiChat({
      slot: countedSlot,
      modelBinding: binding,
      presetId: "preset_live",
      modelLabel: LIVE_MODEL_LABEL,
      orgId: "org_live",
      userId: "user_live",
      chatSessionId: "chs_live",
      turnId: "trn_live",
      modelName: turn.modelName ?? "live-model",
      ...(turn.aliased ? { aliased: true } : {}),
      ...(turn.requestId ? { requestId: turn.requestId } : {}),
      history,
      prompt,
      sink: (turn.sink ?? ((base) => base))({
        append: async (entry) => {
          entries.push(entry);
          const id = Number(prompt.id) + entries.length;
          stored.push({ ...entry, id: String(id) } as TranscriptEntry);
          return id;
        },
      }),
      readAttachment: turn.readAttachment,
      createSession: turn.createSession,
      ...(turn.buildMcpTools ? { buildMcpTools: turn.buildMcpTools } : {}),
      ...(turn.windDownGraceMs !== undefined ? { windDownGraceMs: turn.windDownGraceMs } : {}),
      ...(turn.deadlineMs !== undefined ? { deadlineMs: turn.deadlineMs } : {}),
      system: "You are a helpful assistant.",
      systemSkills: new Set(turn.systemSkills),
      readsSkills: turn.readsSkills ?? true,
      generation: turn.generation ?? {},
      platformMcp: {
        url: `${ORIGIN}/api/mcp/o/org_live?renders_cards=true`,
        headers: {},
        organization: turn.organization ?? LIVE_ORGANIZATION,
        ...(platformFetch ? { fetch: platformFetch } : {}),
        ...(turn.surfaceKey ? { surfaceKey: turn.surfaceKey } : {}),
        ...(turn.inlineRunModel ? { inlineRunModel: turn.inlineRunModel } : {}),
      },
      abortSignal: abortSignal ?? new AbortController().signal,
      recordUsage: (record) => usage.push(record),
    });
    return { outcome, entries, stored, prompt, usage, released: () => released };
  } finally {
    // Idempotent: the engine released it on the nominal path.
    slot!.release();
  }
}

/** `value` as the store's `json` column gives it back. */
const asStored = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

type Turn = Awaited<ReturnType<typeof runTurn>>;

const stepsOf = (entries: TranscriptEntryBody[], type: string) =>
  entries.filter((entry) => entry.kind === "step" && entry.type === type);
/** The closing step's data: the turn's footer. */
const turnEnd = (entries: TranscriptEntryBody[]) =>
  (stepsOf(entries, "turn_end").at(-1) as { data: Record<string, unknown> } | undefined)?.data;
/** The turn recorded a failure: an `error` step. */
const errored = (entries: TranscriptEntryBody[]) => stepsOf(entries, "error").length > 0;
/** Every part of the turn's entries of one kind, in order. */
const toolCalls = (entries: TranscriptEntryBody[]) =>
  entries.flatMap((entry) =>
    entry.kind === "message" && entry.role === "assistant"
      ? entry.parts.filter((part) => part.type === "tool_call")
      : [],
  );
/** The message giving back the summarized skills, in each provider request that carries one. */
const givenBack = (body: string): string[] =>
  (JSON.parse(body) as { messages: { content: string | { text?: string }[] }[] }).messages
    .flatMap(({ content }) =>
      typeof content === "string" ? [content] : content.map((block) => block.text ?? ""),
    )
    .filter(
      (text) => text.startsWith("You loaded these skills") || text.startsWith("Loaded earlier"),
    );
const toolResponses = (entries: TranscriptEntryBody[]) =>
  entries.flatMap((entry) =>
    entry.kind === "message" && entry.role === "tool" ? entry.parts : [],
  );

const RUNNER = ["mcp:read", "mcp:invoke", "agents:run", "runs:read"];
const RUN_SPACES: TurnSpaces["spaces"] = [
  { id: "spc_live", name: "Live", role: "operator", permissions: RUNNER },
  { id: "spc_other", name: "Other", role: "operator", permissions: RUNNER },
  { id: "spc_reader", name: "Reader", role: "viewer", permissions: ["mcp:read", "runs:read"] },
];
const START_RUN: StubSurface["tools"][number] = {
  name: "start_run",
  description: "Launch a run.",
  inputSchema: {
    type: "object",
    properties: {
      kind: { type: "string" },
      space_id: { type: "string" },
      previous_response_id: { type: "string" },
    },
    required: ["kind"],
  },
};

const agentRun = (id: string, over: Partial<AgentRun> = {}): AgentRun => ({
  id,
  packageId: "@acme/brand",
  spaceId: "spc_other",
  versionRef: "1.2.0",
  status: "success",
  ...over,
});
/** An agent's input as its detail serves it. */
const agentInputOf = (
  properties: Record<string, unknown>,
  {
    required = [],
    values = {},
    locked = [],
  }: Record<"required" | "locked", string[]> & {
    values: Record<string, unknown>;
  } = { required: [], values: {}, locked: [] },
) => ({
  schema: { type: "object", properties, required },
  values: {},
  locked_fields: locked,
  in_force: { values, sources: {} },
});

/** How a run the platform launches ends; it succeeds on a text when nothing says otherwise. */
interface RunOutcome {
  status?: string;
  result?: unknown;
  error?: string;
  warnings?: { code: string; field?: string; message: string }[];
}

/**
 * The platform the run tools launch on, holding `runs`, the oldest first; `outcomes` says how an
 * agent's runs end, by its name.
 */
function runPlatform({
  runs = [],
  agentInput = agentInputOf({ message: { type: "string" } }),
  detailRefusal,
  launchRefusal,
  outcomes = {},
}: {
  runs?: AgentRun[];
  agentInput?: unknown;
  detailRefusal?: { status: number; code: string };
  launchRefusal?: { status: number; code: string; errors: readonly Record<string, unknown>[] };
  outcomes?: Record<string, RunOutcome>;
}) {
  const held = [...runs];
  const launches: { url: string; space: string | null; body: unknown }[] = [];
  const details: { url: string; space: string | null }[] = [];
  const touched: string[] = [];
  const outcomeOf = (packageId: string) => outcomes[packageId.split("/")[1]!] ?? {};
  const platformFetch = (async (target: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const req = new Request(target, init);
    const { pathname, search } = new URL(req.url);
    const space = req.headers.get("x-space-id");
    if (pathname.startsWith("/api/mcp/")) return fetch(req);
    if (pathname.startsWith("/api/packages/agents/")) {
      details.push({ url: pathname + search, space });
      return detailRefusal
        ? Response.json(detailRefusal, { status: detailRefusal.status })
        : Response.json({ input: agentInput });
    }
    const packageId =
      pathname === "/api/runs/inline"
        ? "@inline/demo"
        : /^\/api\/agents\/(@[^/]+\/[^/]+)\/run$/.exec(pathname)?.[1];
    if (packageId) {
      launches.push({ url: pathname + search, space, body: await req.json().catch(() => null) });
      if (launchRefusal) return Response.json(launchRefusal, { status: launchRefusal.status });
      const id = `run_new_${launches.length}`;
      const { status = "success", warnings = [] } = outcomeOf(packageId);
      held.push(agentRun(id, { packageId, spaceId: space!, status }));
      return Response.json({ id, packageId, status: "pending", warnings }, { status: 201 });
    }
    const read = held.find(({ id }) => pathname === `/api/runs/${id}`);
    if (!read) return Response.json({ data: [] });
    const { result = { message: `Answer of ${read.id}` }, error } = outcomeOf(read.packageId);
    return Response.json({ ...read, result, error });
  }) as typeof fetch;
  const organization: TurnSpaces = {
    spaces: RUN_SPACES,
    touch: async (space) => void touched.push(space),
    fileSpace: async () => undefined,
    lastRuns: async (agent) => {
      const last = new Map<string, AgentRun>();
      for (const one of held) {
        const name = one.inline ? one.inline.manifest.display_name : one.packageId.split("/")[1];
        if (one.packageId === agent || name === agent) {
          last.set(one.packageId, one);
        }
      }
      return [...last.values()];
    },
  };
  return { fetch: platformFetch, organization, launches, details, touched };
}

describe("runPiChat against a stub provider", () => {
  it("records a full turn, mints a fresh bearer, bills nothing inline, frees the slot", async () => {
    capture.authHeaders.length = 0;
    capture.bodies.length = 0;
    let minted = 0;
    const { outcome, entries, usage } = await runTurn(() => `loopback-${++minted}`);

    // (1) The transcript contract: the answer, then the closing step, no error step.
    expect(outcome).toEqual({ finishReason: "stop", answerText: ANSWER });
    const assistant = entries.filter((e) => e.kind === "message" && e.role === "assistant");
    expect(assistant).toHaveLength(1);
    expect(JSON.stringify(assistant[0])).toContain(ANSWER);
    expect(errored(entries)).toBe(false);
    expect(entries.at(-1)).toEqual(stepsOf(entries, "turn_end")[0]!);
    expect(turnEnd(entries)).toMatchObject({ finish_reason: "stop" });

    // (2) The provider request actually happened, and its Authorization is the
    // freshly minted loopback bearer — NOT the inert `proxy` runtime key, which
    // must never reach the wire in any header or in the body.
    expect(capture.authHeaders.length).toBeGreaterThan(0);
    expect(capture.authHeaders[0]).toBe("Bearer loopback-1");
    expect(minted).toBeGreaterThan(0);
    for (const header of capture.authHeaders) expect(header).not.toContain("proxy");

    // (3) llm-proxy resolves the preset and owns metering: the wire carries the
    // Appstrate preset id, never the upstream model id, and the engine records
    // no inline usage row (one would double-bill).
    const body = JSON.parse(capture.bodies[0]!) as { model?: string };
    expect(body.model).toBe("preset_live");
    // The transcript names the model, not the preset the request addressed.
    expect(assistant[0]).toMatchObject({ model: "live-model" });
    expect(capture.bodies[0]).not.toContain("upstream-model-must-stay-behind-proxy");
    expect(usage).toEqual([]);

    // (4) The slot was released when the turn ended. `release()` is
    // idempotent, so a second call proving nothing — assert via capacity instead.
    const reacquired = acquirePiChatSlot();
    expect(reacquired).not.toBeNull();
    reacquired?.release();
  }, 30_000);

  const pdfBytes = new TextEncoder().encode("%PDF-1.7\nA native document");
  const pdfData = Buffer.from(pdfBytes).toString("base64");
  type WireItem = { role?: string; content?: unknown };
  type Body = { input?: WireItem[]; messages?: WireItem[]; contents?: GeminiContent[] };
  const lastUser = (items: WireItem[] | undefined) =>
    items!.findLast((item) => item.role === "user")!.content;
  const PDF_WIRES = [
    {
      apiShape: "openai-responses",
      piProvider: "openai",
      prompt: (body: Body) => lastUser(body.input),
      attached: {
        type: "input_file",
        filename: "contract.pdf",
        file_data: `data:application/pdf;base64,${pdfData}`,
      },
    },
    {
      apiShape: "anthropic-messages",
      piProvider: "anthropic",
      prompt: (body: Body) => lastUser(body.messages),
      attached: {
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: pdfData },
        // pi-ai's cache mark moves from the stripped reference to the document, the last block.
        cache_control: { type: "ephemeral" },
      },
    },
    {
      apiShape: "openai-completions",
      piProvider: "openai",
      prompt: (body: Body) => lastUser(body.messages),
      attached: {
        type: "file",
        file: { filename: "contract.pdf", file_data: `data:application/pdf;base64,${pdfData}` },
      },
    },
    {
      apiShape: GEMINI_API,
      piProvider: "google",
      prompt: (body: Body) => body.contents!.findLast(({ role }) => role === "user")!.parts,
      attached: { inlineData: { mimeType: "application/pdf", data: pdfData } },
    },
  ] as const;

  it.each(PDF_WIRES)(
    "sends a current PDF inside the $apiShape user message through the existing bearer",
    async ({ apiShape, piProvider, prompt, attached }) => {
      capture.bodies.length = 0;
      capture.authHeaders.length = 0;
      const readAttachment = mock(async () => ({ mime: "application/pdf", bytes: pdfBytes }));
      const { entries, usage } = await runTurn(() => "pdf-bearer", undefined, undefined, {
        model: { ...orgModel(), apiShape, pi_provider: piProvider, input: ["text", "image"] },
        text: "Read this document",
        files: [fileOf("pdf")],
        readAttachment,
      });
      expect(readAttachment).toHaveBeenCalledTimes(1);
      expect(capture.authHeaders).toEqual(["Bearer pdf-bearer"]);
      expect(prompt(JSON.parse(capture.bodies[0]!))).toContainEqual(attached);
      expect(capture.bodies[0]).not.toContain("[pdf:");
      expect(JSON.stringify(entries)).not.toContain(pdfData);
      expect(errored(entries)).toBe(false);
      expect(usage).toEqual([]);
    },
    30_000,
  );

  /** A connector call answered on step 1 with `resources` (plus a status line). */
  function connectorSurface(resources: { mimeType: string; blob: string }[]): StubSurface {
    const name = "call_integration_tool";
    return {
      tools: [
        {
          name,
          inputSchema: {
            type: "object",
            properties: { tool: { type: "string" }, arguments: { type: "object" } },
          },
        },
      ],
      call: {
        name,
        arguments: { tool: "crm__api_call", arguments: { read_as_file: true } },
        steps: 1,
        result: {
          content: [
            { type: "text", text: '{"results":[{"status":200}]}' },
            ...resources.map((resource, i) => ({
              type: "resource",
              resource: { uri: `urn:uuid:document-${i}`, ...resource },
            })),
          ],
        },
      },
    };
  }

  describe("inline subscription usage", () => {
    function binding(window = 200_000, requests = subscriptionRequests("test-inline")) {
      const oauth = createPiOAuthModelBinding(
        {
          modelId: "claude-sonnet-4-5",
          apiShape: "anthropic-messages",
          baseUrl: ORIGIN,
          accessToken: "test-inline",
          credentialId: "test",
          input: ["text"],
          contextWindow: window,
          maxTokens: 8_192,
          reasoning: false,
          cost: {
            input: 1,
            output: 1,
            cacheRead: 1,
            cacheWrite: 1,
            tiers: [
              { inputTokensAbove: 100_000, input: 5, output: 5, cacheRead: 5, cacheWrite: 5 },
            ],
          },
        },
        { pi_provider: "anthropic", pi_dialect: null },
      );
      return { ...oauth, requests };
    }

    it.each([{ truncated: false }, { truncated: true }])(
      "meters both calls of a split summary (truncated prefix: $truncated)",
      async ({ truncated }) => {
        capture.bodies.length = 0;
        // The last assistant alone exceeds Pi's 20k retained tail, so the cut splits that turn.
        const history = conversation(
          ["user", "History marker"],
          ["assistant", "Old answer"],
          ["user", "Prefix marker" + "x".repeat(16_000)],
          ["assistant", "y".repeat(90_000)],
        );
        anthropicCompletion = (n) =>
          n <= 2
            ? { input: 60_000, output: 100, truncated: truncated && n === 2 }
            : { input: 12, output: 4 };
        const { usage, entries } = await runTurn(() => "unused", undefined, undefined, {
          binding: binding(32_000),
          history,
          text: "Continue",
        });
        expect(capture.bodies).toHaveLength(3);
        expect(capture.bodies[0]).toContain("History marker");
        expect(capture.bodies[1]).toContain("Prefix marker");
        expect(capture.bodies[1]).not.toContain("History marker");
        const summaries = stepsOf(entries, "compaction").flatMap((step) =>
          step.kind === "step" && typeof step.data.summary === "string" ? [step.data.summary] : [],
        );
        expect(summaries.length > 0).toBe(!truncated);
        expect(usage).toHaveLength(1);
        expect(usage[0]).toMatchObject({ inputTokens: 120_012, outputTokens: 204 });
        expect(usage[0]).not.toHaveProperty("tiers");
      },
      30_000,
    );

    it("bands each provider call independently, including cached input", async () => {
      capture.bodies.length = 0;
      mcpSurface = connectorSurface([]);
      anthropicCompletion = (n) =>
        n === 1
          ? { input: 20_000, output: 1_000 }
          : { input: 30_000, cached: 80_000, output: 2_000 };
      const { usage } = await runTurn(() => "unused", undefined, undefined, { binding: binding() });
      expect(usage).toHaveLength(1);
      expect(usage[0]).toMatchObject({
        inputTokens: 50_000,
        outputTokens: 3_000,
        cacheReadTokens: 80_000,
        tiers: [
          {
            input_tokens_above: 100_000,
            input_tokens: 30_000,
            output_tokens: 2_000,
            cache_read_input_tokens: 80_000,
            cache_creation_input_tokens: 0,
          },
        ],
      });
    }, 30_000);

    it("records a settled provider call when the session then throws", async () => {
      capture.bodies.length = 0;
      const { usage, entries } = await runTurn(() => "unused", undefined, undefined, {
        binding: binding(),
        createSession: async (options) => {
          const { session } = await (await loadPiCodingAgentSdk()).createAgentSession(options);
          const prompt = session.prompt.bind(session);
          session.prompt = async (...args) => {
            await prompt(...args);
            throw new Error("tool host crashed");
          };
          return { session };
        },
      });
      expect(errored(entries)).toBe(true);
      expect(turnEnd(entries)).toMatchObject({ finish_reason: "error" });
      expect(usage).toHaveLength(1);
      expect(usage[0]).toMatchObject({ inputTokens: 12, outputTokens: 4 });
    }, 30_000);

    it.each([1, 2])(
      "records only settled usage when request %i fails",
      async (failedAt) => {
        capture.bodies.length = 0;
        mcpSurface = connectorSurface([]);
        providerRefusal = (_body, n) => (n >= failedAt ? AUTH_REFUSAL : undefined);
        const { usage, entries } = await runTurn(() => "unused", undefined, undefined, {
          binding: binding(),
        });
        expect(errored(entries)).toBe(true);
        expect(usage).toHaveLength(failedAt - 1);
        if (failedAt === 2) expect(usage[0]).toMatchObject({ inputTokens: 12, outputTokens: 4 });
      },
      30_000,
    );

    const minutes = (n: number) => Date.now() + n * 60_000;

    it("renews a token the provider refuses mid-turn and goes on", async () => {
      capture.authHeaders.length = 0;
      capture.bodies.length = 0;
      mcpSurface = connectorSurface([]);
      // The shape pi-ai sends as a bearer.
      const token = (name: string) => ({
        accessToken: `sk-ant-oat-${name}`,
        expiresAt: minutes(60),
      });
      const refresh = mock(async () => token("renewed"));
      // The first request is served; the token expires before the second.
      providerRefusal = (_body, n) => (n === 2 ? AUTH_REFUSAL : undefined);
      const auth = tokenRequestAuth({
        read: async () => token("first"),
        refresh,
        isDead: () => false,
      });
      const { outcome, entries } = await runTurn(() => "unused", undefined, undefined, {
        binding: binding(undefined, subscriptionRequests("unused", { auth })),
      });
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(capture.authHeaders).toEqual([
        "Bearer sk-ant-oat-first",
        "Bearer sk-ant-oat-first",
        "Bearer sk-ant-oat-renewed",
      ]);
      expect(capture.bodies[2]).toBe(capture.bodies[1]!);
      expect(outcome).toEqual({ finishReason: "stop", answerText: ANSWER });
      expect(errored(entries)).toBe(false);
    }, 30_000);

    it("reports a revoked credential as unavailable, without replaying the request", async () => {
      capture.bodies.length = 0;
      providerRefusal = () => AUTH_REFUSAL;
      const revoked = new Error("refresh token revoked: secret-refresh-token");
      const auth = tokenRequestAuth({
        read: async () => ({ accessToken: "first", expiresAt: minutes(60) }),
        refresh: async () => {
          throw revoked;
        },
        isDead: (error) => error === revoked,
      });
      const { result, warn, error } = await recordingWarnAndError(() =>
        runTurn(() => "unused", undefined, undefined, {
          binding: binding(undefined, subscriptionRequests("unused", { auth })),
        }),
      );
      expect(capture.bodies).toHaveLength(1);
      expect(turnEnd(result.entries)).toMatchObject({
        finish_reason: "error",
        error_category: "credential_unavailable",
        error_retryable: false,
      });
      expect(JSON.stringify([result.entries, warn, error])).not.toContain("secret-refresh-token");
    }, 30_000);

    it("asks the provider nothing with a credential already dead when the turn reads it", async () => {
      capture.bodies.length = 0;
      const dead = new Error("needs reconnection");
      const read = async () => {
        throw dead;
      };
      const auth = tokenRequestAuth({ read, refresh: read, isDead: (error) => error === dead });
      const { entries } = await runTurn(() => "unused", undefined, undefined, {
        binding: binding(undefined, subscriptionRequests("unused", { auth })),
      });
      expect(capture.bodies).toHaveLength(0);
      expect(turnEnd(entries)).toMatchObject({
        finish_reason: "error",
        error_category: "credential_unavailable",
        error_retryable: false,
      });
    }, 30_000);

    it("cuts a stream the provider leaves silent", async () => {
      let requests = 0;
      const silent = (async () => {
        requests += 1;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(": connected\n\n"));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }) as unknown as typeof fetch;
      const { entries } = await runTurn(() => "unused", undefined, undefined, {
        binding: binding(
          undefined,
          subscriptionRequests("silent", {
            fetch: silent,
            bounds: { firstResponseMs: 5_000, idleMs: 50 },
          }),
        ),
      });
      // The cut is retried once, like any upstream failure of a turn.
      expect(requests).toBe(2);
      expect(turnEnd(entries)).toMatchObject({
        finish_reason: "error",
        error_category: "upstream_unavailable",
      });
    }, 30_000);

    it("closes on the model's error when the turn deadline falls as it fails", async () => {
      capture.bodies.length = 0;
      mcpSurface = connectorSurface([]);
      providerRefusal = () => AUTH_REFUSAL;
      const deadlineMs = 1_000;
      const deadlineAt = Date.now() + deadlineMs;
      const { entries, outcome } = await runTurn(() => "unused", undefined, undefined, {
        binding: binding(),
        deadlineMs,
        // The deadline lands once the error is recorded, before the turn closes.
        sink: (base) => ({
          ...base,
          append: async (entry) => {
            const id = await base.append(entry);
            if (entry.kind === "step" && entry.type === "error") {
              await Bun.sleep(Math.max(0, deadlineAt - Date.now()) + 100);
            }
            return id;
          },
        }),
      });
      expect(Date.now()).toBeGreaterThan(deadlineAt);
      expect(errored(entries)).toBe(true);
      expect(turnEnd(entries)).toMatchObject({ finish_reason: "error" });
      expect(outcome.finishReason).toBe("error");
      expect(stepsOf(entries, "deadline")).toEqual([]);
    }, 30_000);
  });

  const toolPdfData = btoa("%PDF-1.7 connector-only file");
  const pdfResource = { mimeType: "application/pdf", blob: toolPdfData };
  const toolPdfUrl = `data:application/pdf;base64,${toolPdfData}`;

  it.each([
    {
      apiShape: "anthropic-messages",
      piProvider: "anthropic",
      // pi-ai merges the step's results into one user message of tool_result blocks.
      toolPart: (body: Body) =>
        (lastUser(body.messages) as { type: string; tool_use_id: string; content: unknown }[]).find(
          (block) => block.type === "tool_result" && block.tool_use_id === "call_connector_1",
        ),
      expected: (part: unknown) =>
        expect(part).toMatchObject({
          content: expect.arrayContaining([
            {
              type: "document",
              source: { type: "base64", media_type: "application/pdf", data: toolPdfData },
            },
          ]),
          // pi-ai's cache mark stays on the last block of the last message.
          cache_control: { type: "ephemeral" },
        }),
    },
    {
      apiShape: "openai-completions",
      piProvider: "openai",
      // Tool messages are text only: the PDF follows them in a user message.
      toolPart: (body: Body) => {
        const at = body.messages!.findIndex(
          (item) => item.role === "tool" && JSON.stringify(item).includes("call_connector_1"),
        );
        expect(JSON.stringify(body.messages![at])).not.toContain(toolPdfData);
        return body.messages![at + 1];
      },
      expected: (part: unknown) =>
        expect(part).toEqual({
          role: "user",
          content: [
            { type: "text", text: "Attached PDF(s) from tool result:" },
            { type: "file", file: { filename: "document.pdf", file_data: toolPdfUrl } },
          ],
        }),
    },
  ] as const)(
    "sends a connector PDF on the $apiShape wire in the next provider request",
    async ({ apiShape, piProvider, toolPart, expected }) => {
      capture.bodies.length = 0;
      mcpSurface = connectorSurface([pdfResource]);
      const { entries } = await runTurn(() => "tool-read", undefined, undefined, {
        model: { ...orgModel(), apiShape, pi_provider: piProvider, input: ["text", "image"] },
      });
      expect(capture.bodies).toHaveLength(2);
      expect(capture.bodies[0]).not.toContain(toolPdfData);
      expect(capture.bodies[1]).not.toContain("[pdf:");
      expected(toolPart(JSON.parse(capture.bodies[1]!)));
      expect(JSON.stringify(entries)).not.toContain(toolPdfData);
      expect(errored(entries)).toBe(false);
    },
    30_000,
  );

  it("adds a connector PDF to pi-ai's own tool image message on Chat Completions", async () => {
    capture.bodies.length = 0;
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    mcpSurface = connectorSurface([{ mimeType: "image/png", blob: png }, pdfResource]);
    await runTurn(() => "tool-read", undefined, undefined, {
      model: { ...orgModel(), input: ["text", "image"] },
    });
    const messages = (JSON.parse(capture.bodies[1]!) as Body).messages!;
    const at = messages.findIndex((item) => item.role === "tool");
    // pi-ai writes this caption: renamed, the PDF gets a message of its own and this fails.
    expect(messages[at + 1]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "Attached image(s) from tool result:" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
        { type: "file", file: { filename: "document.pdf", file_data: toolPdfUrl } },
      ],
    });
    expect(messages.slice(at + 2).some((item) => item.role === "user")).toBe(false);
  }, 30_000);

  it.each([1, CHAT_TOOL_STEP_BUDGET])(
    "sends a connector PDF received on tool step %i in the next provider request, with only its receipt in the transcript",
    async (steps) => {
      capture.bodies.length = 0;
      const name = "call_integration_tool";
      const data = btoa("%PDF-1.7 connector-only file");
      const args = {
        tool: "crm__api_call",
        arguments: {
          read_as_file: true,
          requests: [{ method: "GET", target: "https://example.test/contract" }],
        },
      };
      mcpSurface = {
        tools: [
          {
            name,
            inputSchema: {
              type: "object",
              properties: { tool: { type: "string" }, arguments: { type: "object" } },
            },
          },
        ],
        call: {
          name,
          arguments: args,
          steps,
          result: {
            content: [
              { type: "text", text: '{"results":[{"status":200}]}' },
              {
                type: "resource",
                resource: { uri: "urn:uuid:document", mimeType: "application/pdf", blob: data },
              },
            ],
          },
        },
      };
      const { entries } = await runTurn(() => "tool-read", undefined, undefined, {
        model: { ...orgModel(), apiShape: "openai-responses", input: ["text", "image"] },
      });
      expect(capture.bodies).toHaveLength(steps + 1);
      // Each tool exchange is stored between the model calls; a spent budget asks for the final
      // answer as a `reprompt` step of the same turn.
      const budgetSpent = steps === CHAT_TOOL_STEP_BUDGET;
      const kinds: string[] = entries.map((e) => (e.kind === "step" ? e.type : e.role));
      expect(kinds).toEqual([
        ...Array.from({ length: steps }, () => ["assistant", "tool"]).flat(),
        ...(budgetSpent ? ["reprompt"] : []),
        "assistant",
        "turn_end",
      ]);
      expect(turnEnd(entries)).toMatchObject({
        step_count: steps + 1,
        tool_step_budget_reached: budgetSpent,
      });
      if (budgetSpent) {
        expect(stepsOf(entries, "reprompt")[0]).toMatchObject({
          data: { text: CHAT_FINAL_STEP_SYSTEM_PROMPT, reason: "tool_step_budget" },
        });
      }
      expect(capture.bodies.slice(0, steps).some((body) => body.includes(data))).toBe(false);
      const last = JSON.parse(capture.bodies.at(-1)!);
      if (steps === CHAT_TOOL_STEP_BUDGET) {
        expect(last.input.at(-1)).toMatchObject({
          role: "user",
          content: [{ type: "input_text", text: CHAT_FINAL_STEP_SYSTEM_PROMPT }],
        });
      }
      const output = last.input.find(
        (item: { type?: string; call_id?: string }) =>
          item.type === "function_call_output" && item.call_id === `call_connector_${steps}`,
      );
      expect(output.output).toContainEqual({
        type: "input_file",
        filename: "document.pdf",
        file_data: `data:application/pdf;base64,${data}`,
      });
      expect(toolCalls(entries)[0]).toMatchObject({ arguments: args });
      const receipt = toolResponses(entries).at(-1);
      expect(JSON.stringify(receipt?.response)).toContain("application/pdf");
      expect(JSON.stringify(entries)).not.toContain(data);
    },
    30_000,
  );

  /** A model that asks for `name` on each of its first `steps` requests, then answers in text. */
  function toolLoopSurface(name: string, steps: number, declared: boolean): StubSurface {
    return {
      tools: declared ? [{ name, inputSchema: { type: "object", properties: {} } }] : [],
      call: { name, arguments: {}, steps, result: { content: [{ type: "text", text: "ok" }] } },
    };
  }

  // The model here keeps asking for a tool five requests past the budget. Left unbounded, each of
  // those requests is answered "Tool … not found" and followed by another one.
  const OVERRUN = 5;

  it("makes one closing request after the tool-step budget, whatever the model answers", async () => {
    capture.bodies.length = 0;
    mcpSurface = toolLoopSurface("get_me", CHAT_TOOL_STEP_BUDGET + OVERRUN, true);
    const { entries } = await runTurn(() => "closing-step");

    expect(capture.bodies).toHaveLength(CHAT_MAX_STEPS);
    expect(mcpToolCalls).toBe(CHAT_TOOL_STEP_BUDGET);
    // The closing request is the tool-less one.
    const closing = JSON.parse(capture.bodies.at(-1)!) as {
      tools?: unknown[];
      messages: unknown[];
    };
    expect(closing.tools ?? []).toEqual([]);
    expect(JSON.stringify(closing.messages.at(-1))).toContain(CHAT_FINAL_STEP_SYSTEM_PROMPT);
    expect(turnEnd(entries)).toMatchObject({
      finish_reason: "stop",
      step_count: CHAT_MAX_STEPS,
      tool_step_budget_reached: true,
    });
    expect(errored(entries)).toBe(false);
  }, 30_000);

  it("reaches the tool-step budget on calls to a tool that does not exist", async () => {
    capture.bodies.length = 0;
    mcpSurface = toolLoopSurface("get_me", CHAT_TOOL_STEP_BUDGET + OVERRUN, false);
    const { entries } = await runTurn(() => "unknown-tool");

    expect(capture.bodies).toHaveLength(CHAT_MAX_STEPS);
    expect(mcpToolCalls).toBe(0);
    expect(turnEnd(entries)).toMatchObject({
      finish_reason: "stop",
      step_count: CHAT_MAX_STEPS,
      tool_step_budget_reached: true,
    });
    expect(errored(entries)).toBe(false);
  }, 30_000);

  it("sends real image pixels unless the model is declared text-only, unknown modalities included", async () => {
    const bytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
      "base64",
    );
    const readAttachment = mock(async () => ({ mime: "image/png", bytes }));
    const cases: [OrgModel["input"], boolean][] = [
      [["text", "image"], true],
      [null, true],
      [["text"], false],
    ];
    for (const [input, sent] of cases) {
      capture.bodies.length = 0;
      const { entries } = await runTurn(() => "image-bearer", undefined, undefined, {
        model: { ...orgModel(), input },
        text: "Read this image",
        files: [fileOf("image")],
        readAttachment,
      });
      const body = capture.bodies[0]!;
      expect(body).toContain("appfile://file_live_image");
      expect(body.includes("data:image/png;base64,")).toBe(sent);
      expect(body).not.toContain("image omitted");
      expect(errored(entries)).toBe(false);
    }
    expect(readAttachment).toHaveBeenCalledTimes(2);
  }, 30_000);

  describe("a file the model refuses", () => {
    const PNG =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const IMAGE_POINTER = "[image withheld: the provider rejected the request carrying it]";
    const PDF_POINTER = "[PDF withheld: the provider rejected the request carrying it]";
    const WITHHELD_LOG = "chat turn withheld files after a provider refusal";
    // DeepSeek's answer to a PDF part on Chat Completions.
    const FILE_REFUSAL: ProviderError = {
      status: 400,
      message: "file must have a file_id or file_data",
      type: "invalid_request_error",
    };
    /** Refuses every request carrying one of `data`. */
    const refusing =
      (...data: string[]) =>
      (body: string) =>
        data.some((d) => body.includes(d)) ? FILE_REFUSAL : undefined;
    const vision = (apiShape: OrgModel["apiShape"] = "openai-completions"): OrgModel => ({
      ...orgModel(),
      apiShape,
      pi_provider: apiShape === "anthropic-messages" ? "anthropic" : "openai",
      input: ["text", "image"],
    });

    /** A user message attaching one file of each kind named. */
    const attaching = (...kinds: ("image" | "pdf")[]) => ({
      text: "Read these files",
      files: kinds.map(fileOf),
    });
    const readFiles: PiChatInput["readAttachment"] = async (uri) =>
      uri.endsWith("image")
        ? { mime: "image/png", bytes: Buffer.from(PNG, "base64") }
        : { mime: "application/pdf", bytes: pdfBytes };
    const answered = (turn: Turn) => turn.outcome.answerText;

    it("replays a PDF refused on Chat Completions once without it, and the turn answers", async () => {
      capture.bodies.length = 0;
      providerRefusal = refusing(pdfData);
      const { result, warn } = await recordingWarnAndError(() =>
        runTurn(() => "pdf-refused", undefined, undefined, {
          model: vision(),
          ...attaching("pdf"),
          readAttachment: readFiles,
        }),
      );
      expect(capture.bodies).toHaveLength(2);
      expect(capture.bodies[0]).toContain(pdfData);
      expect(capture.bodies[1]).not.toContain(pdfData);
      expect(capture.bodies[1]).toContain(PDF_POINTER);
      // The failed attempt is forgotten: the turn ends as a stop, with no error category. The
      // refused request itself stays in the transcript as an errored message and an `error` step.
      expect(turnEnd(result.entries)).not.toHaveProperty("error_category");
      expect(answered(result)).toContain(ANSWER);
      expect(turnEnd(result.entries)).toMatchObject({ finish_reason: "stop" });
      expect(JSON.stringify(turnEnd(result.entries))).not.toContain("error_category");
      expect(warn.filter(([msg]) => msg === MODEL_ERROR_LOG)).toEqual([]);
      const logged = warn.filter(([msg]) => msg === WITHHELD_LOG);
      expect(logged).toHaveLength(1);
      expect(logged[0]![1]).toEqual({
        orgId: "org_live",
        presetId: "preset_live",
        chatSessionId: "chs_live",
        api: "openai-completions",
        withheld: ["pdf"],
      });
    }, 30_000);

    it("retries a refused PDF using the checkpoint produced by the previous turn", async () => {
      const summaryText = "Earlier turns agreed on invoice 731";
      const model = { ...vision("anthropic-messages"), contextWindow: 48_000, maxTokens: 8_192 };
      const history = conversation(["user", "Discarded original text"], ["assistant", "Old reply"]);
      const retained = "Retained question " + "x".repeat(82_000);
      capture.bodies.length = 0;
      // The first response crosses the threshold. The following request is Pi's summary.
      anthropicCompletion = (n) =>
        n === 1 ? { input: 41_000, output: 4 } : { input: 20, output: 8, text: summaryText };
      const previous = await runTurn(() => "test-bearer", undefined, undefined, {
        model,
        history,
        text: retained,
      });
      expect(capture.bodies).toHaveLength(2);
      const compaction = stepsOf(previous.entries, "compaction")[0] as
        { data: Record<string, unknown> } | undefined;
      expect(String(compaction?.data.summary)).toContain(summaryText);
      expect(compaction?.data.kept_from_entry_id).toBe(previous.prompt.id);

      capture.bodies.length = 0;
      anthropicCompletion = undefined;
      providerRefusal = refusing(pdfData);
      const next = await runTurn(() => "test-bearer", undefined, undefined, {
        model,
        history: [...history, previous.prompt, ...previous.stored],
        ...attaching("pdf"),
        readAttachment: readFiles,
      });
      expect(capture.bodies).toHaveLength(2);
      for (const body of capture.bodies) {
        expect(body).toContain(summaryText);
        expect(body).toContain("Retained question");
        expect(body).toContain(ANSWER);
        expect(body).not.toContain("Discarded original text");
      }
      expect(capture.bodies[0]).toContain(pdfData);
      expect(capture.bodies[1]).not.toContain(pdfData);
      expect(capture.bodies[1]).toContain(PDF_POINTER);
      expect(answered(next)).toContain(ANSWER);
      expect(turnEnd(next.entries)).not.toHaveProperty("error_category");
      expect(turnEnd(next.entries)).toMatchObject({ finish_reason: "stop" });
      expect(stepsOf(next.entries, "compaction")).toEqual([]);
    }, 30_000);

    const TEXT_TYPES = [
      { apiShape: "openai-completions", textType: "text" },
      { apiShape: "anthropic-messages", textType: "text" },
      { apiShape: "openai-responses", textType: "input_text" },
    ] as const;

    it.each(TEXT_TYPES)(
      "withholds the PDF, then the image too, of a $apiShape user message",
      async ({ apiShape, textType }) => {
        capture.bodies.length = 0;
        providerRefusal = refusing(pdfData, PNG);
        const { entries } = await runTurn(() => "both-refused", undefined, undefined, {
          model: vision(apiShape),
          ...attaching("image", "pdf"),
          readAttachment: readFiles,
        });
        expect(capture.bodies).toHaveLength(3);
        expect(capture.bodies[0]).toContain(pdfData);
        expect(capture.bodies[0]).toContain(PNG);
        expect(capture.bodies[1]).toContain(PNG);
        expect(capture.bodies[1]).not.toContain(pdfData);
        const last = capture.bodies[2]!;
        expect(last).not.toContain(PNG);
        expect(last).not.toContain(pdfData);
        for (const pointer of [IMAGE_POINTER, PDF_POINTER]) {
          expect(last).toContain(JSON.stringify({ type: textType, text: pointer }).slice(1, -1));
        }
        expect(turnEnd(entries)).not.toHaveProperty("error_category");
        expect(turnEnd(entries)).toMatchObject({ finish_reason: "stop" });
      },
      30_000,
    );

    it.each(TEXT_TYPES)(
      "replays a $apiShape step refused for a tool's files without running the tool again",
      async ({ apiShape }) => {
        capture.bodies.length = 0;
        mcpSurface = connectorSurface([{ mimeType: "image/png", blob: PNG }, pdfResource]);
        providerRefusal = refusing(toolPdfData, PNG);
        const { entries } = await runTurn(() => "tool-refused", undefined, undefined, {
          model: vision(apiShape),
        });
        // Step 1 calls the tool, step 2 carries its files and is refused, its replays answer.
        expect(mcpToolCalls).toBe(1);
        expect(toolCalls(entries)).toHaveLength(1);
        expect(capture.bodies).toHaveLength(4);
        expect(capture.bodies[1]).toContain(toolPdfData);
        expect(capture.bodies[1]).toContain(PNG);
        expect(capture.bodies[2]).toContain(PNG);
        expect(capture.bodies[2]).not.toContain(toolPdfData);
        expect(capture.bodies[2]).toContain(PDF_POINTER);
        // The withheld PDF is not also claimed as delivered beside its pointer.
        expect(capture.bodies.some((body) => body.includes("PDF supplied"))).toBe(false);
        expect(capture.bodies[3]).not.toContain(PNG);
        expect(capture.bodies[3]).toContain(IMAGE_POINTER);
        expect(capture.bodies[3]).toContain(PDF_POINTER);
        expect(turnEnd(entries)).not.toHaveProperty("error_category");
        expect(turnEnd(entries)).toMatchObject({ finish_reason: "stop" });
      },
      30_000,
    );

    it("keeps the first error when every replay is refused the same way", async () => {
      capture.bodies.length = 0;
      providerRefusal = (_body, n) => ({
        ...FILE_REFUSAL,
        message: `Unsupported parameter: 'temperature' is not supported with this model. (#${n})`,
      });
      const { result, warn } = await recordingWarnAndError(() =>
        runTurn(() => "non-file-4xx", undefined, undefined, {
          model: vision(),
          ...attaching("image", "pdf"),
          readAttachment: readFiles,
        }),
      );
      // The PDF-less replay, the file-less one, then the first error stands.
      expect(capture.bodies).toHaveLength(3);
      expect(capture.bodies[2]).not.toContain(PNG);
      expect(capture.bodies[2]).not.toContain(pdfData);
      expect(turnEnd(result.entries)).toMatchObject({
        finish_reason: "error",
        error_category: "invalid_request",
      });
      const logged = warn.find(([msg]) => msg === MODEL_ERROR_LOG)?.[1] as { err?: string };
      expect(logged.err).toContain("(#1)");
      expect(warn.filter(([msg]) => msg === WITHHELD_LOG)).toEqual([]);
    }, 30_000);

    it("ends a turn stopped during the replay as a stop, not as the refused attempt's error", async () => {
      capture.bodies.length = 0;
      providerRefusal = refusing(pdfData);
      let arrived!: () => void;
      const replayArrived = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      providerPark = { arrived, settle: () => {} };
      const stopped = new AbortController();
      const logs = await recordingWarnAndError(async () => {
        const turn = runTurn(() => "stop-during-replay", stopped.signal, undefined, {
          model: vision(),
          ...attaching("pdf"),
          readAttachment: readFiles,
        });
        await replayArrived;
        stopped.abort(new Error("stopped by user"));
        return turn;
      });
      expect(capture.bodies).toHaveLength(2);
      expect(logs.warn.filter(([msg]) => msg === MODEL_ERROR_LOG)).toEqual([]);
      expect(logs.warn.filter(([msg]) => msg === WITHHELD_LOG)).toEqual([]);
      const { entries } = logs.result;
      expect(turnEnd(entries)).not.toHaveProperty("error_category");
      expect(turnEnd(entries)).toMatchObject({ finish_reason: "cancelled" });
      expect(JSON.stringify(turnEnd(entries))).not.toContain("error_category");
    }, 30_000);

    it("lets Pi retry a replay that hits a 503", async () => {
      capture.bodies.length = 0;
      providerRefusal = (body, n) =>
        n === 2
          ? { status: 503, message: "Service unavailable", type: "server_error" }
          : refusing(pdfData)(body);
      const { entries, outcome } = await runTurn(() => "replay-503", undefined, undefined, {
        model: vision(),
        ...attaching("pdf"),
        readAttachment: readFiles,
      });
      expect(capture.bodies.length).toBeGreaterThanOrEqual(3);
      expect(capture.bodies[0]).toContain(pdfData);
      for (const body of capture.bodies.slice(1)) {
        expect(body).not.toContain(pdfData);
        expect(body).toContain(PDF_POINTER);
      }
      expect(turnEnd(entries)).not.toHaveProperty("error_category");
      expect(outcome.answerText).toContain(ANSWER);
    }, 30_000);

    const STREAMED = [
      { apiShape: "openai-completions" },
      { apiShape: "openai-responses" },
    ] as const;
    const PARTIAL = "Le contrat prévoit";
    const STREAM_FAILURE = "the attached file could not be processed";

    it.each(STREAMED)(
      "ends a $apiShape turn in its error when the failed attempt already streamed text",
      async ({ apiShape }) => {
        capture.bodies.length = 0;
        providerStreamFailure = (body) =>
          body.includes(pdfData) ? { text: PARTIAL, message: STREAM_FAILURE } : undefined;
        const { entries, outcome } = await runTurn(
          () => "streamed-then-failed",
          undefined,
          undefined,
          {
            model: vision(apiShape),
            ...attaching("pdf"),
            readAttachment: readFiles,
          },
        );
        // No replay: the client already holds the first attempt's words.
        expect(outcome.answerText).toBe(PARTIAL);
        expect(capture.bodies).toHaveLength(1);
        expect(errored(entries)).toBe(true);
        expect(turnEnd(entries)).toMatchObject({ finish_reason: "error" });
      },
      30_000,
    );

    it("keeps a partial answer when Pi retries and the retry is refused before any content", async () => {
      capture.bodies.length = 0;
      providerStreamFailure = (_body, n) =>
        n === 1 ? { text: PARTIAL, message: "temporarily unavailable: server error" } : undefined;
      providerRefusal = (body, n) => (n > 1 ? refusing(pdfData)(body) : undefined);
      const { entries, outcome } = await runTurn(() => "partial-retry", undefined, undefined, {
        model: vision(),
        ...attaching("pdf"),
        readAttachment: readFiles,
      });
      expect(capture.bodies.map((body) => body.includes(pdfData))).toEqual([true, true]);
      expect(outcome.answerText).toBe(PARTIAL);
      expect(errored(entries)).toBe(true);
      expect(turnEnd(entries)).toMatchObject({ finish_reason: "error" });
    }, 30_000);

    it("keeps the PDF when the Codex stream reports a quota error", async () => {
      const requests: string[] = [];
      const codex = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          expect(req.headers.get("content-encoding")).toBe("zstd");
          const body = await Bun.zstdDecompress(await req.arrayBuffer());
          requests.push(new TextDecoder().decode(body));
          return new Response(
            `data: ${JSON.stringify({
              type: "error",
              status: 429,
              error: {
                code: "usage_limit_reached",
                message: "You have hit your ChatGPT usage limit.",
              },
            })}\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      });
      try {
        const claims = btoa(
          JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test" } }),
        );
        const binding = createPiOAuthModelBinding(
          {
            modelId: "codex-test",
            apiShape: "openai-codex-responses",
            baseUrl: codex.url.origin,
            accessToken: `test.${claims}.test`,
            credentialId: "test",
            cost: null,
            contextWindow: 128000,
            maxTokens: 4096,
            reasoning: false,
            input: ["text", "image"],
          },
          { pi_provider: "openai-codex", pi_dialect: null },
        );
        const { entries } = await runTurn(() => "unused", undefined, undefined, {
          binding: { ...binding, requests: subscriptionRequests(binding.runtimeApiKey) },
          ...attaching("pdf"),
          readAttachment: readFiles,
        });
        expect(requests.map((body) => body.includes(pdfData))).toEqual([true]);
        expect(turnEnd(entries)).toMatchObject({ finish_reason: "error" });
      } finally {
        await codex.stop(true);
      }
    }, 30_000);

    it.each(STREAMED)(
      "still replays a $apiShape attempt that failed mid-stream before any content",
      async ({ apiShape }) => {
        capture.bodies.length = 0;
        providerStreamFailure = (body) =>
          body.includes(pdfData) ? { text: "", message: STREAM_FAILURE } : undefined;
        const { entries, outcome } = await runTurn(
          () => "failed-before-content",
          undefined,
          undefined,
          {
            model: vision(apiShape),
            ...attaching("pdf"),
            readAttachment: readFiles,
          },
        );
        expect(capture.bodies).toHaveLength(2);
        expect(capture.bodies[1]).toContain(PDF_POINTER);
        expect(outcome.answerText).toBe(ANSWER);
        expect(turnEnd(entries)).not.toHaveProperty("error_category");
        expect(turnEnd(entries)).toMatchObject({ finish_reason: "stop" });
      },
      30_000,
    );

    it("keeps withholding the refused kind on the later steps of the turn", async () => {
      capture.bodies.length = 0;
      const surface = connectorSurface([]);
      // The replay (request 2) calls the tool; request 3 answers.
      mcpSurface = { ...surface, call: { ...surface.call!, steps: 2 } };
      providerRefusal = refusing(pdfData);
      const { entries, outcome } = await runTurn(() => "later-step", undefined, undefined, {
        model: vision(),
        ...attaching("pdf"),
        readAttachment: readFiles,
      });
      expect(mcpToolCalls).toBe(1);
      expect(capture.bodies).toHaveLength(3);
      expect(capture.bodies[2]).not.toContain(pdfData);
      expect(capture.bodies[2]).toContain(PDF_POINTER);
      expect(turnEnd(entries)).not.toHaveProperty("error_category");
      expect(outcome.answerText).toContain(ANSWER);
    }, 30_000);
  });

  it("sends an alias's public level as its backing's nearest", async () => {
    // The loopback listing is unprojected: the binding carries the backing
    // (deepseek-flash: off/low/high/max), which Pi's session clamps to.
    capture.bodies.length = 0;
    const alias: OrgModel = {
      ...orgModel(),
      modelId: "deepseek-flash",
      providerId: "deepseek",
      pi_provider: "deepseek",
      // As the listing resolves them off the record: its dialect and its reasoning.
      pi_dialect: piModelDialect(getPiModel("deepseek", "deepseek-flash", "openai-completions")!),
      reasoning: true,
    };
    await runTurn(() => "bearer", undefined, undefined, {
      model: alias,
      generation: { reasoning_level: "medium" },
    });
    expect(JSON.parse(capture.bodies[0]!)).toMatchObject({ reasoning_effort: "high" });
  }, 30_000);

  it("answers the ended runs of a woken turn, which the next turn replays", async () => {
    capture.bodies.length = 0;
    const wokenBy = "A run you launched ended. Its result: run_live_done";
    const history = conversation(["user", "lance le run"], ["assistant", "Le run est fini"]);
    const woken = await runTurn(() => "bearer", undefined, undefined, { history, wokenBy });
    expect(woken.outcome).toEqual({ finishReason: "stop", answerText: ANSWER });
    expect(capture.bodies[0]!.split(wokenBy)).toHaveLength(2);

    capture.bodies.length = 0;
    await runTurn(() => "bearer", undefined, undefined, {
      history: [...history, woken.prompt, ...woken.stored],
      text: "et ensuite ?",
    });
    expect(capture.bodies[0]!.split(wokenBy)).toHaveLength(2);
    expect(capture.bodies[0]).toContain("et ensuite ?");
  }, 30_000);

  it("keeps the prompt in the leading system block on a later turn", async () => {
    // The history is rebuilt from stored entries, which carry no system
    // message. On a model that takes mid-conversation system messages, Pi
    // would otherwise send the whole prompt after the user's message as an
    // "Updated system prompt section", with no leading system block.
    capture.bodies.length = 0;
    const record = getPiModel("anthropic", "claude-sonnet-5-5", "anthropic-messages");
    expect(record).toBeDefined();
    const binding = createPiProxyModelBinding({
      model: {
        ...orgModel(),
        apiShape: "anthropic-messages",
        pi_provider: "anthropic",
        pi_dialect: piModelDialect(record!),
      },
      origin: ORIGIN,
      mintBearer: () => "bearer",
    })!;
    // Proves nothing unless the bound model still takes mid-conversation system messages.
    expect(binding.model.compat).toMatchObject({ supportsMidConvoSystemMessages: true });
    const history = conversation(["user", "Bonjour"], ["assistant", "Salut"]);
    await runTurn(() => "bearer", undefined, undefined, { binding, history });
    const body = JSON.parse(capture.bodies[0]!) as { system?: Array<{ text: string }> };
    expect(body.system ?? []).toContainEqual(
      expect.objectContaining({ text: expect.stringContaining("You are a helpful assistant.") }),
    );
    expect(capture.bodies[0]).not.toContain("Updated system prompt section");
  }, 30_000);

  it("sends inference through the binding's dispatch, never over a socket to its origin", async () => {
    // The origin never resolves: a request sent over the global fetch would fail the turn, so
    // only the in-process seam (the platform app re-entered) can answer.
    capture.bodies.length = 0;
    const dispatched: string[] = [];
    const dispatch = (async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      dispatched.push(request.url);
      const url = new URL(request.url);
      return fetch(`${ORIGIN}${url.pathname}${url.search}`, {
        method: request.method,
        headers: request.headers,
        body: await request.arrayBuffer(),
      });
    }) as typeof fetch;
    const binding = createPiProxyModelBinding({
      model: orgModel(),
      origin: "http://in-process.appstrate.invalid",
      mintBearer: () => "bearer",
      dispatch,
    })!;
    const { entries } = await runTurn(() => "bearer", undefined, undefined, { binding });
    expect(errored(entries)).toBe(false);
    expect(capture.bodies.length).toBeGreaterThan(0);
    expect(dispatched.length).toBe(capture.bodies.length);
    expect(dispatched.every((url) => url.startsWith("http://in-process.appstrate.invalid/"))).toBe(
      true,
    );
  }, 30_000);

  it("mints a NEW bearer per provider request rather than reusing one", async () => {
    // The guard against the 60 s loopback token outliving a multi-step turn. If
    // the auth extension were dropped, the header would be the inert runtime
    // key and this assertion fails — the test can fail, which is the point.
    capture.authHeaders.length = 0;
    capture.bodies.length = 0;
    let minted = 0;
    await runTurn(() => `fresh-${++minted}`);

    expect(capture.authHeaders.length).toBe(minted);
    expect(new Set(capture.authHeaders).size).toBe(capture.authHeaders.length);
    expect(capture.authHeaders.every((h) => h.startsWith("Bearer fresh-"))).toBe(true);
  }, 30_000);

  it("closes a stopped turn as cancelled, with no error step", async () => {
    // The engine's OUTER catch is the only place the abort suppression lives: a failure
    // that surfaces while the turn is already aborted is a stop, never an `error` step.
    // That exit is only reachable through the engine, on a stop that lands during setup,
    // before the prompt's own try/catch exists to swallow it. Aborting the signal up
    // front is exactly that shape: `buildPlatformMcpTools` is the first await and it
    // throws on an already-aborted signal.
    //
    // Delete the suppression and this fails twice over: an `error` step is recorded,
    // and the closing step gains an `error_category` — a user pressing stop would be
    // shown a failed turn.
    const stopped = new AbortController();
    stopped.abort(new Error("stopped by user"));
    const { entries, outcome } = await runTurn(() => "unused", stopped.signal);

    expect(entries.map((e) => (e.kind === "step" ? e.type : e.role))).toEqual(["turn_end"]);
    expect(turnEnd(entries)).toMatchObject({ finish_reason: "cancelled" });
    // The outcome says what the closing step says.
    expect(outcome.finishReason).toBe("cancelled");
    // Nothing about the abort is recorded as a failure: no category, no retryable flag, no request id.
    expect(JSON.stringify(entries)).not.toContain("error_category");
    expect(JSON.stringify(entries)).not.toContain("error_retryable");
  }, 30_000);

  it("records a tool result the model read inline whole, and replays it whole on the next turn", async () => {
    capture.bodies.length = 0;
    const big = "résultat ".repeat(1_200);
    expect(Buffer.byteLength(big)).toBeGreaterThan(10_000);
    mcpSurface = {
      tools: [{ name: "echo", inputSchema: { type: "object", properties: {} } }],
      call: { name: "echo", arguments: {}, steps: 1, result: {} },
    };
    mcpAnswer = () => ({ content: [{ type: "text", text: big }] });
    const { stored, prompt } = await runTurn(() => "loopback-big");

    const [response] = toolResponses(stored) as Array<{ response: unknown }>;
    expect(JSON.stringify(response!.response)).not.toContain("__truncated");
    expect(JSON.stringify(response!.response)).toContain(big.slice(0, 5_000));

    // The next turn's rebuilt history holds it whole: the model keeps what it was given.
    capture.bodies.length = 0;
    mcpAnswer = null;
    mcpSurface = EMPTY_SURFACE;
    await runTurn(() => "loopback-next", undefined, undefined, {
      history: [...[prompt, ...stored]],
      text: "et ensuite ?",
    });
    expect(capture.bodies[0]).toContain(big.slice(0, 5_000));
  }, 30_000);

  // Providers cache a prompt by its exact prefix: the first request of a turn must start with the
  // last request of the turn before, byte for byte.
  describe.each([
    {
      apiShape: "anthropic-messages",
      piProvider: "anthropic",
      messages: "messages",
      reasoning: "claude-sonnet-5-5",
    },
    {
      apiShape: "openai-responses",
      piProvider: "openai",
      messages: "input",
      reasoning: "gpt-6-sol",
    },
    {
      apiShape: "openai-completions",
      piProvider: "deepseek",
      messages: "messages",
      reasoning: "deepseek-flash",
    },
    {
      apiShape: GEMINI_API,
      piProvider: "google",
      messages: "contents",
      reasoning: GEMINI_4,
    },
  ] as const)(
    "the prompt cache across turns, on $apiShape",
    ({ apiShape, piProvider, messages, reasoning }) => {
      type Wire = Record<string, unknown>;
      // The breakpoint moves to the newest message; it is no part of the cached text.
      const text = (value: unknown): string =>
        JSON.stringify(value, (key, inner) => (key === "cache_control" ? undefined : inner)) ?? "";
      const sent = (body: string): string[] =>
        (JSON.parse(body) as Record<string, unknown[]>)[messages]!.map(text);
      /** What a provider caches before the messages. */
      const opening = (body: string): string => {
        const { tools, system, instructions, systemInstruction } = JSON.parse(body) as Wire;
        return text({ tools, system, instructions, systemInstruction });
      };

      const liveModel = (over: Partial<OrgModel> = {}): OrgModel => ({
        ...orgModel(),
        apiShape,
        pi_provider: piProvider,
        ...over,
      });

      /** Runs a turn, then one more on what the store gives back of it. */
      async function acrossTurns(
        turn: Parameters<typeof runTurn>[3] = {},
        afterFirst: () => void = () => {},
      ) {
        const model = turn.model ?? liveModel();
        capture.bodies.length = 0;
        const { stored, prompt } = await runTurn(() => "bearer", undefined, undefined, {
          ...turn,
          model,
        });
        expect(errored(stored)).toBe(false);
        const last = capture.bodies.at(-1)!;
        afterFirst();
        capture.bodies.length = 0;
        await runTurn(() => "bearer", undefined, undefined, {
          ...turn,
          files: undefined,
          model,
          history: [prompt, ...stored].map(asStored),
          text: "et ensuite ?",
        });
        return { last, next: capture.bodies[0]!, stored };
      }

      function expectReused(last: string, next: string) {
        expect(opening(next)).toBe(opening(last));
        const before = sent(last);
        expect(sent(next).slice(0, before.length)).toEqual(before);
      }

      const tool = (name: string) => ({
        name,
        inputSchema: { type: "object" as const, properties: {} },
      });
      const says = (value: string) => ({ content: [{ type: "text", text: value }] });
      /** Calls `calls` on the first request, answers on the next. */
      const script = (...calls: ConnectorCall[]) => {
        providerScript = (step) => (step === 1 ? { calls } : undefined);
      };

      it("keeps the order of a call's arguments", async () => {
        mcpSurface = { tools: [tool("echo")] };
        mcpAnswer = () => says('{"zeta":1,"a":2}');
        script({
          id: "call_1",
          name: "echo",
          arguments: '{"zeta":{"bb":1,"a":[{"y":1,"x":2}]},"q":"x","2":0,"10":0}',
        });
        const { last, next } = await acrossTurns();
        expect(last).toContain("zeta");
        expectReused(last, next);
      }, 30_000);

      const fileRead = (contents: string) => {
        mcpSurface = { tools: [tool("read")] };
        mcpAnswer = (_name, { uri }) => ({
          content: [
            {
              type: "resource",
              resource: { uri: String(uri), mimeType: "text/plain", text: contents },
            },
          ],
        });
        script({ id: "call_1", name: "read", arguments: '{"uri":"appfile://file_live_text"}' });
      };

      it("keeps the content of a file read", async () => {
        fileRead("le contrat du client");
        const { last, next } = await acrossTurns();
        expect(last).toContain("le contrat du client");
        expectReused(last, next);
      }, 30_000);

      it("keeps a text result over 64 KiB whole", async () => {
        const long = "é".repeat(100 * 1024);
        fileRead(long);
        const { last, next } = await acrossTurns();
        expect(last).toContain(long);
        expectReused(last, next);
      }, 30_000);

      it("keeps two parallel results in the order of their calls, not of their arrival", async () => {
        mcpSurface = { tools: [tool("slow"), tool("quick")] };
        const quickDone = Promise.withResolvers<void>();
        mcpAnswer = async (name) => {
          if (name === "slow") await quickDone.promise;
          return says(`from ${name}`);
        };
        script(
          { id: "call_slow", name: "slow", arguments: "{}" },
          { id: "call_quick", name: "quick", arguments: "{}" },
        );
        const { last, next, stored } = await acrossTurns({
          // The slow call answers only once Pi is done with the quick one.
          createSession: async (options) => {
            const { session } = await (await loadPiCodingAgentSdk()).createAgentSession(options);
            session.subscribe((event) => {
              if (event.type === "tool_execution_end" && event.toolName === "quick") {
                quickDone.resolve();
              }
            });
            return { session };
          },
        });
        expect(toolResponses(stored).map(({ id }) => id.split("|")[0])).toEqual([
          "call_quick",
          "call_slow",
        ]);
        expectReused(last, next);
      }, 30_000);

      it("keeps a failed call as the model read it", async () => {
        mcpSurface = { tools: [tool("echo")] };
        mcpAnswer = () => ({ ...says("refusé par le serveur"), isError: true });
        script({ id: "call_1", name: "echo", arguments: "{}" });
        const { last, next } = await acrossTurns();
        expect(last).toContain("refusé par le serveur");
        expectReused(last, next);
      }, 30_000);

      it("keeps the text a message opens its calls with", async () => {
        mcpSurface = { tools: [tool("echo")] };
        mcpAnswer = () => says("ok");
        providerScript = (step) =>
          step === 1
            ? { text: "Je regarde.", calls: [{ id: "call_1", name: "echo", arguments: "{}" }] }
            : undefined;
        const { last, next } = await acrossTurns();
        expect(last).toContain("Je regarde.");
        expectReused(last, next);
      }, 30_000);

      // Some models are told their effort inside the conversation, one marker per message they wrote.
      it("keeps an agent's answer the user read, on the turns after the one it ended", async () => {
        const model = liveModel();
        const agent = runPlatform({ runs: [agentRun("run_1")] });
        mcpSurface = { tools: [START_RUN] };
        script({
          id: "call_1",
          name: "continue_run",
          arguments: '{"agent":"brand","answer_to":"user"}',
        });
        let history: TranscriptEntry[] = [];
        const turn = async (text: string) => {
          capture.bodies.length = 0;
          const { stored, prompt } = await runTurn(() => "bearer", undefined, agent.fetch, {
            model,
            organization: agent.organization,
            history,
            text,
          });
          expect(errored(stored)).toBe(false);
          expect(capture.bodies).toHaveLength(1);
          history = [...history, prompt, ...stored].map(asStored);
          return capture.bodies[0]!;
        };
        const ended = await turn("demande-lui");
        providerScript = null;
        const next = await turn("et ensuite ?");
        const later = await turn("merci");
        expectReused(ended, next);
        expectReused(next, later);
        // The answer, then the user's message: nothing stands between them.
        const [asked, answer, followUp] = sent(next).slice(-3);
        expect(asked).toContain("continue_run");
        expect(answer).toContain("Answer of run_new_1");
        expect(answer).toContain("The user has read this answer, as the agent wrote it.");
        expect(followUp).toContain("et ensuite ?");
      }, 30_000);

      it("keeps the effort each message was asked for", async () => {
        mcpSurface = { tools: [tool("echo")] };
        mcpAnswer = () => says("ok");
        script({ id: "call_1", name: "echo", arguments: "{}" });
        const { last, next } = await acrossTurns({
          model: liveModel({
            modelId: reasoning,
            pi_dialect: piModelDialect(getPiModel(piProvider, reasoning, apiShape)!),
            reasoning: true,
          }),
          generation: { reasoning_level: "medium" },
        });
        expect(last).toMatch(/(?:effort|thinkingLevel)"/);
        expectReused(last, next);
      }, 30_000);

      it("keeps a message with an attached file as one text", async () => {
        const csv = {
          type: "file",
          uri: "appfile://file_live_csv",
          mime_type: "text/csv",
          name: "ventes.csv",
        } as const;
        const { last, next } = await acrossTurns({ text: "résume ce fichier", files: [csv] });
        expect(last).toContain("ventes.csv");
        expectReused(last, next);
      }, 30_000);

      // The image itself is the one accepted loss: the next turn reads a pointer in its place.
      it("puts a pointer in the place of an image, and keeps the texts around it", async () => {
        const png =
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
        mcpSurface = { tools: [tool("call_integration_tool")] };
        mcpAnswer = () => ({
          content: [
            { type: "text", text: "avant" },
            { type: "image", mimeType: "image/png", data: png },
            { type: "text", text: "après" },
          ],
          _meta: { "dev.appstrate/relayed": true },
        });
        script({ id: "call_1", name: "call_integration_tool", arguments: '{"tool":"photo"}' });
        const { last, next } = await acrossTurns({
          model: liveModel({ input: ["text", "image"] }),
        });
        expect(last).toContain(png);
        expect(next).not.toContain(png);
        expect(opening(next)).toBe(opening(last));
        const before = sent(last);
        const holder = before.findIndex((message) => message.includes("avant"));
        expect(sent(next).slice(0, holder)).toEqual(before.slice(0, holder));
        const [result] = JSON.stringify(sent(next)[holder]).match(/avant.*après/)!;
        expect(result).toContain("[image image/png, 70 bytes");
      }, 30_000);
    },
  );

  // A cancelled answer keeps its text alone on replay: its reasoning was never closed. Any other
  // message of the running preset replays whole, one the output limit cut included: a call replayed without the reasoning it came with is refused on every later turn
  // (OpenAI: a `function_call` whose `fc_` id was paired with a `reasoning` item; Anthropic: a
  // `tool_use` without its `thinking` block).
  const REPLAY_WIRES = [
    {
      apiShape: "openai-responses",
      piProvider: "openai",
      signature: (n: string) =>
        JSON.stringify({
          type: "reasoning",
          id: `rs_${n}`,
          summary: [],
          encrypted_content: `enc_${n}`,
        }),
      callId: (n: string) => `call_${n}|fc_${n}`,
    },
    {
      apiShape: "anthropic-messages",
      piProvider: "anthropic",
      signature: (n: string) => `sig_${n}`,
      callId: (n: string) => `toolu_${n}`,
    },
  ] as const;

  it.each(REPLAY_WIRES)(
    "replays a cancelled $apiShape answer as its text alone, any other message with its reasoning",
    async ({ apiShape, piProvider, signature, callId }) => {
      capture.bodies.length = 0;
      const assistant = (
        id: string,
        finish: "tool_call" | "length" | "cancelled",
        n: string,
        calls = true,
      ): TranscriptEntry => ({
        id,
        turn_id: "trn_1",
        kind: "message",
        role: "assistant",
        model: "live-model",
        finish_reason: finish,
        parts: [
          { type: "reasoning", content: `pensée ${n}`, signature: signature(n) },
          { type: "text", content: `Texte ${n}` },
          ...(calls
            ? [{ type: "tool_call" as const, id: callId(n), name: "search", arguments: { q: n } }]
            : []),
        ],
      });
      const result = (id: string, n: string, isError: boolean): TranscriptEntry => ({
        id,
        turn_id: "trn_1",
        kind: "message",
        role: "tool",
        parts: [
          {
            type: "tool_call_response",
            id: callId(n),
            response: `réponse ${n}`,
            is_error: isError,
          },
        ],
      });
      const history: TranscriptEntry[] = [
        userEntry("1", "cherche"),
        assistant("2", "tool_call", "done"),
        result("3", "done", false),
        // Cut at the token limit: Pi answered its call with an error, and the model went on.
        assistant("4", "length", "limited"),
        result("5", "limited", true),
        assistant("6", "length", "cut", false),
        {
          id: "7",
          turn_id: "trn_1",
          kind: "step",
          type: "reprompt",
          level: "info",
          data: { text: "continue" },
        },
        assistant("8", "cancelled", "stopped"),
        {
          id: "9",
          turn_id: "trn_1",
          kind: "step",
          type: "turn_end",
          level: "info",
          data: { finish_reason: "stop", model_id: "preset_live" },
        },
      ];
      await runTurn(() => "replay-bearer", undefined, undefined, {
        model: { ...orgModel(), apiShape, pi_provider: piProvider },
        history,
        text: "et alors ?",
      });

      // One request: a replayed message never reads as this turn's truncated answer to recover.
      expect(capture.bodies).toHaveLength(1);
      const body = capture.bodies[0]!;
      expect(body).toContain("Texte stopped");
      for (const trace of ["pensée stopped", "enc_stopped", "sig_stopped", callId("stopped")]) {
        expect(body).not.toContain(trace);
      }
      expect(body).toContain("réponse limited");
      if (apiShape === "openai-responses") {
        const input = (JSON.parse(body) as { input: Array<Record<string, unknown>> }).input;
        const calls = input.flatMap((item, at) => (item.type === "function_call" ? [at] : []));
        expect(calls.map((at) => input[at]!.id)).toEqual(["fc_done", "fc_limited"]);
        // Each one's reasoning item goes before it, as the provider paired them.
        const reasoning = input.flatMap((item, at) => (item.type === "reasoning" ? [at] : []));
        expect(reasoning.map((at) => input[at]!.id)).toEqual(["rs_done", "rs_limited", "rs_cut"]);
        for (const [n, at] of calls.entries()) expect(reasoning[n]!).toBeLessThan(at);
        expect(reasoning[1]!).toBeGreaterThan(calls[0]!);
      } else {
        const messages = (JSON.parse(body) as { messages: Array<{ content: unknown }> }).messages;
        const blocks = messages.flatMap((message) =>
          Array.isArray(message.content) ? (message.content as Array<Record<string, unknown>>) : [],
        );
        const paired = blocks.flatMap((block) =>
          block.type === "thinking"
            ? [block.signature]
            : block.type === "tool_use"
              ? [block.id]
              : [],
        );
        expect(paired).toEqual([
          "sig_done",
          "toolu_done",
          "sig_limited",
          "toolu_limited",
          "sig_cut",
        ]);
      }
    },
    30_000,
  );

  const SIGNED_WIRES: {
    apiShape: OrgModel["apiShape"];
    piProvider: string;
    callId: string;
    parts: Extract<TranscriptEntry, { role: "assistant" }>["parts"];
    expectSent(body: string, kept: boolean): void;
  }[] = [
    {
      apiShape: "openai-responses",
      piProvider: "openai",
      callId: "call_1|fc_1",
      parts: [
        {
          type: "reasoning",
          content: "pensée",
          signature: JSON.stringify({ type: "reasoning", id: "rs_1", summary: [] }),
        },
        { type: "tool_call", id: "call_1|fc_1", name: "search", arguments: {} },
      ],
      expectSent(body, kept) {
        const { input } = JSON.parse(body) as { input: Array<Record<string, unknown>> };
        expect(input.some((item) => item.id === "rs_1")).toBe(kept);
        // Another model's call goes without the item id its reasoning was paired with.
        expect(input.find((item) => item.type === "function_call")?.id).toBe(
          kept ? "fc_1" : undefined,
        );
      },
    },
    {
      apiShape: GEMINI_API,
      piProvider: "google",
      callId: "call_1",
      parts: [
        { type: "tool_call", id: "call_1", name: "search", arguments: {}, signature: "Y2FsbA==" },
        { type: "text", content: "", signature: "bGFzdA==" },
      ],
      expectSent(body, kept) {
        const { contents } = JSON.parse(body) as { contents: GeminiContent[] };
        const functionCall = { name: "search", args: {} };
        expect(contents.find(({ role }) => role === "model")!.parts).toEqual(
          kept
            ? [
                { functionCall, thoughtSignature: "Y2FsbA==" },
                { text: "", thoughtSignature: "bGFzdA==" },
              ]
            : [{ functionCall }],
        );
      },
    },
  ];

  it.each(
    SIGNED_WIRES.flatMap((wire) => [
      { ...wire, name: "a preset named by its model's id", aliased: false, kept: true },
      { ...wire, name: "an alias", aliased: true, kept: false },
    ]),
  )(
    "hands back the running preset's $apiShape signatures on $name: $kept",
    async ({ apiShape, piProvider, callId, parts, expectSent, aliased, kept }) => {
      capture.bodies.length = 0;
      const history: TranscriptEntry[] = [
        userEntry("1", "cherche"),
        {
          id: "2",
          turn_id: "trn_1",
          kind: "message",
          role: "assistant",
          model: "preset_live",
          finish_reason: "tool_call",
          parts,
        },
        {
          id: "3",
          turn_id: "trn_1",
          kind: "message",
          role: "tool",
          parts: [{ type: "tool_call_response", id: callId, response: "ok", is_error: false }],
        },
        {
          id: "4",
          turn_id: "trn_1",
          kind: "step",
          type: "turn_end",
          level: "info",
          data: { finish_reason: "stop", model_id: "preset_live" },
        },
      ];
      await runTurn(() => "bearer", undefined, undefined, {
        model: { ...orgModel(), apiShape, pi_provider: piProvider },
        history,
        modelName: "preset_live",
        aliased,
      });
      expectSent(capture.bodies[0]!, kept);
    },
    30_000,
  );

  it("reads no answer in a message that only closes its signature", async () => {
    capture.bodies.length = 0;
    mcpSurface = { tools: [{ name: "echo", inputSchema: { type: "object", properties: {} } }] };
    mcpAnswer = () => ({ content: [{ type: "text", text: "ok" }] });
    providerScript = (step) => ({
      ...(step === 1 ? { text: "Je regarde." } : {}),
      calls: step === 1 ? [{ id: "call_1", name: "echo", arguments: "{}" }] : [],
    });
    const { outcome, stored } = await runTurn(() => "bearer", undefined, undefined, {
      model: { ...orgModel(), apiShape: GEMINI_API, pi_provider: "google" },
    });
    expect(stored.findLast((entry) => entry.kind === "message")).toMatchObject({
      role: "assistant",
      parts: [{ type: "text", content: "", signature: btoa("end_sig_2") }],
    });
    expect(outcome.answerText).toBe("Je regarde.");
  }, 30_000);

  it("settles the live message and closes the live channel when the store fails", async () => {
    const calls: string[] = [];
    const { outcome } = await runTurn(() => "loopback-store", undefined, undefined, {
      sink: (base) => ({
        append: async (entry) => {
          if (entry.kind === "message" && entry.role === "assistant") {
            throw new Error("store unavailable");
          }
          return base.append(entry);
        },
        live: {
          delta: () => calls.push("delta"),
          endMessage: () => {
            calls.push("endMessage");
            return "live_1";
          },
          settled: (key) => calls.push(`settled:${key}`),
          close: async () => {
            calls.push("close");
          },
        },
      }),
    });
    expect(outcome.answerText).toBe(ANSWER);
    expect(calls).toContain("settled:live_1");
    expect(calls.at(-1)).toBe("close");
  }, 30_000);

  it("stores the assistant entry with the key its pieces streamed under", async () => {
    const { entries } = await runTurn(() => "loopback-key", undefined, undefined, {
      sink: (base) => ({
        append: base.append,
        live: {
          delta: () => {},
          endMessage: () => "live_key",
          settled: () => {},
          close: async () => {},
        },
      }),
    });
    const assistant = entries.filter((e) => e.kind === "message" && e.role === "assistant");
    expect(assistant.length).toBeGreaterThan(0);
    for (const entry of assistant) expect(entry).toMatchObject({ message: "live_key" });
  }, 30_000);

  it("stamps the bound model on the closing step of BOTH engine exits", async () => {
    // What only the engine can show is that each of its two exits hands the closing
    // step the turn's model. The loop-returned exit is a normal turn; the escaped-
    // exception exit is a stop that lands during setup (see the test above).
    const completed = await runTurn(() => "loopback-model");
    expect(turnEnd(completed.entries)).toMatchObject({
      finish_reason: "stop",
      model_id: "preset_live",
      model_label: LIVE_MODEL_LABEL,
    });

    const stopped = new AbortController();
    stopped.abort(new Error("stopped by user"));
    const escaped = await runTurn(() => "unused", stopped.signal);
    expect(turnEnd(escaped.entries)).toMatchObject({
      finish_reason: "cancelled",
      model_id: "preset_live",
      model_label: LIVE_MODEL_LABEL,
    });
  }, 30_000);

  it("logs a turn the provider refused once, at warn, with the raw cause", async () => {
    // The transcript carries the category alone: this line is the only place the
    // provider's answer is kept.
    providerRefusal = () => AUTH_REFUSAL;
    const logs = await recordingWarnAndError(() => runTurn(() => "loopback-refused"));

    expect(turnEnd(logs.result.entries)).toMatchObject({
      finish_reason: "error",
      error_category: "credential_unavailable",
    });
    expect((stepsOf(logs.result.entries, "error")[0] as { data: unknown }).data).toMatchObject({
      error_category: "credential_unavailable",
    });
    expect(JSON.stringify(logs.result.entries)).not.toContain("Authentication Fails");
    const lines = logs.warn.filter(([msg]) => msg === MODEL_ERROR_LOG);
    expect(lines).toHaveLength(1);
    expect(lines[0]![1]).toMatchObject({
      chatSessionId: "chs_live",
      orgId: "org_live",
      presetId: "preset_live",
      category: "credential_unavailable",
    });
    expect(String((lines[0]![1] as { err: unknown }).err)).toContain("401");
    expect(logs.error).toEqual([]);
  }, 30_000);

  it.each(["the llm-proxy", "a subscription"])(
    "tells an exhausted quota that only the headers tell, through %s",
    async (route) => {
      providerRefusal = () => ({
        status: 429,
        type: "rate_limit_error",
        message: "Try again later.",
        headers: { "retry-after": "97879" },
      });
      const subscription = createPiOAuthModelBinding(
        {
          modelId: "live-model",
          apiShape: "openai-completions",
          baseUrl: `${server.url.origin}/v1`,
          accessToken: "tok",
          credentialId: "crd_live",
          cost: null,
          contextWindow: 128_000,
          maxTokens: 4_096,
          reasoning: false,
          input: null,
        },
        { pi_provider: null, pi_dialect: null },
      );
      const { entries } = await runTurn(
        () => "loopback-refused",
        undefined,
        undefined,
        route === "a subscription"
          ? { binding: { ...subscription, requests: subscriptionRequests("tok") } }
          : {},
      );
      expect(turnEnd(entries)).toMatchObject({
        finish_reason: "error",
        error_category: "rate_limited",
        error_retryable: true,
        error_reason: "quota_exhausted",
      });
    },
    30_000,
  );

  it("logs a provider-reported failure under the request id the user is shown", async () => {
    // The commonest failure: the provider answers with an error, the loop
    // returns, nothing throws. The id on the turn is only worth showing if a
    // server log line carries it — with the cause the client never sees.
    providerRefusal = () => AUTH_REFUSAL;
    const logged: Array<Record<string, unknown>> = [];
    const spy = (msg: string, data?: Record<string, unknown>) => void logged.push({ msg, ...data });
    const original = { warn: logger.warn, error: logger.error };
    logger.warn = spy as unknown as typeof logger.warn;
    logger.error = spy as unknown as typeof logger.error;
    let entries: Turn["entries"];
    try {
      ({ entries } = await runTurn(() => "loopback-refused", undefined, undefined, {
        requestId: "req_turn1",
      }));
    } finally {
      Object.assign(logger, original);
    }

    const turn = turnEnd(entries);
    expect(turn).toMatchObject({
      finish_reason: "error",
      error_category: "credential_unavailable",
      request_id: "req_turn1",
    });
    const line = logged.find((data) => data.requestId === turn?.request_id);
    expect(line).toMatchObject({
      msg: "chat turn failed on a model error",
      category: "credential_unavailable",
    });
    expect(String(line?.err)).toContain("Authentication Fails");
  }, 30_000);

  it("tears the live Pi session down when a stop lands mid-inference", async () => {
    // The two other stop cases in this file abort during CONSTRUCTION — one up
    // front, one on a wedged MCP handshake — so neither ever reaches
    // `createAgentSession`, and `typedSession.abort()` in the engine's catch
    // was asserted nowhere. Delete it and every one of those cases still
    // passes: the turn closes, the slot is released, and the Pi loop keeps
    // running against the provider until the turn deadline, billing tokens
    // nobody will ever read.
    //
    // Parking the provider request is what makes that observable. The engine's
    // own await returns on abort either way (`untilAborted` races the signal),
    // so the ONLY difference the outside world can see is whether the upstream
    // request is torn down with the session.
    let arrived!: () => void;
    const requestArrived = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let settle!: (clientAborted: boolean) => void;
    const providerTornDown = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    // One tool exchange settles first; the provider request after it is the one parked.
    capture.bodies.length = 0;
    mcpSurface = {
      tools: [{ name: "echo", inputSchema: { type: "object", properties: {} } }],
      call: { name: "echo", arguments: {}, steps: 1, result: {} },
    };
    mcpAnswer = () => {
      providerPark = { arrived, settle };
      return { content: [{ type: "text", text: "echo:ping" }] };
    };

    const stopped = new AbortController();
    const logs = await recordingWarnAndError(async () => {
      const turn = runTurn(() => "loopback-midflight", stopped.signal);
      // Only press stop once the completions request has actually landed —
      // that is the proof the session exists and the prompt is in flight.
      await requestArrived;
      stopped.abort(new Error("stopped by user"));
      return turn;
    });

    const { entries } = logs.result;
    expect(await providerTornDown).toBe(true);
    // A stop is not a model error, and not a failure: neither line is written.
    expect(logs.warn.filter(([msg]) => msg === MODEL_ERROR_LOG)).toEqual([]);
    expect(logs.error).toEqual([]);
    // Still a closed, non-error turn (same contract as the other stops), keeping the exchange it
    // settled before the stop.
    expect(errored(entries)).toBe(false);
    expect(JSON.stringify(toolResponses(entries))).toContain("echo:ping");
    expect(turnEnd(entries)).toMatchObject({ finish_reason: "cancelled" });
    expect(entries.at(-1)).toEqual(stepsOf(entries, "turn_end")[0]!);
  }, 30_000);

  it("closes on its deadline with what it wrote, and no failure", async () => {
    capture.bodies.length = 0;
    mcpSurface = {
      tools: [{ name: "echo", inputSchema: { type: "object", properties: {} } }],
      call: { name: "echo", arguments: {}, steps: 1, result: {} },
    };
    let settle!: (clientAborted: boolean) => void;
    const providerTornDown = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    mcpAnswer = () => {
      providerPark = { arrived: () => {}, settle };
      return { content: [{ type: "text", text: "echo:ping" }] };
    };
    const { entries, outcome } = await runTurn(() => "loopback-deadline", undefined, undefined, {
      deadlineMs: 1_500,
    });
    expect(await providerTornDown).toBe(true);
    expect(outcome.finishReason).toBe("deadline");
    expect(JSON.stringify(toolResponses(entries))).toContain("echo:ping");
    expect(errored(entries)).toBe(false);
    expect(entries.slice(-2)).toEqual([
      { kind: "step", type: "deadline", level: "warn", data: { deadline_ms: 1_500 } },
      expect.objectContaining({ type: "turn_end" }),
    ]);
    expect(turnEnd(entries)).toMatchObject({ finish_reason: "deadline", step_count: 2 });
  }, 30_000);

  it("closes on its deadline when the platform MCP never answers", async () => {
    capture.bodies.length = 0;
    let releaseHandshake!: () => void;
    mcpConnectGate = new Promise<void>((resolve) => {
      releaseHandshake = resolve;
    });
    try {
      const turn = await runTurn(() => "never-minted", undefined, undefined, { deadlineMs: 50 });
      expect(turn.released()).toBeGreaterThan(0);
      expect(turn.entries.map((e) => (e.kind === "step" ? e.type : e.role))).toEqual([
        "deadline",
        "turn_end",
      ]);
      expect(turn.outcome.finishReason).toBe("deadline");
      expect(capture.bodies).toEqual([]);
    } finally {
      mcpConnectGate = null;
      releaseHandshake();
    }
  }, 5_000);

  it("releases the slot when a WEDGED platform-MCP handshake is stopped", async () => {
    // The turn's whole CONSTRUCTION phase must observe a stop: a platform MCP that never
    // answers `server/discover` (a DB pool exhausted by concurrent runs, a module hook that
    // never settles) would otherwise park the turn forever, hold its slot for the life of the
    // process, and leave the user's own stop doing nothing. Six such turns exhaust
    // `CHAT_PI_MAX_CONCURRENCY` and every later chat 429s until restart.
    //
    // Own timeout, deliberately short: on an engine that does not observe the stop this does
    // not fail, it hangs (for the MCP SDK's 60 s default request timeout).
    capture.bodies.length = 0;
    let releaseHandshake!: () => void;
    mcpConnectGate = new Promise<void>((resolve) => {
      releaseHandshake = resolve;
    });

    const stopped = new AbortController();
    try {
      // Press stop once construction is genuinely parked on the handshake.
      const stopTimer = setTimeout(() => stopped.abort(new Error("stopped by user")), 50);
      const turn = await runTurn(() => "never-minted", stopped.signal);
      clearTimeout(stopTimer);

      expect(turn.released()).toBeGreaterThan(0);
      // It closed as a whole turn, not as a bare truncation: a reader still gets its closing
      // step, and nothing about the stop is a failure.
      expect(turn.entries.map((e) => (e.kind === "step" ? e.type : e.role))).toEqual(["turn_end"]);
      expect(turnEnd(turn.entries)).toMatchObject({ finish_reason: "cancelled" });
      expect(capture.bodies).toEqual([]);
    } finally {
      mcpConnectGate = null;
      releaseHandshake();
    }
  }, 5_000);

  it("releases the slot when the MCP close never settles", async () => {
    // `await mcpTools?.close()` at the turn's end is the last unbounded await between the
    // producer and its return: a close that never settles would hold the turn open and the
    // slot with it. Unbounded, this test does not fail, it HANGS.
    //
    // A real close always settles, so the real builder is wrapped and only its `close`
    // replaced. The real client is closed by hand at the end so it does not outlive the test.
    let real: Awaited<ReturnType<typeof buildPlatformMcpTools>> | undefined;
    const buildMcpTools: NonNullable<PiChatInput["buildMcpTools"]> = async (opts) => {
      real = await buildPlatformMcpTools(opts);
      return { ...real, close: () => new Promise<void>(() => {}) };
    };

    const warnSpy = mock(() => {});
    const originalWarn = logger.warn;
    logger.warn = warnSpy as unknown as typeof logger.warn;
    const startedAt = Date.now();
    try {
      const { released, entries, outcome } = await runTurn(
        () => "loopback-close",
        undefined,
        undefined,
        {
          buildMcpTools,
          // The bound is under test, not its production length.
          windDownGraceMs: 100,
        },
      );

      // The turn returned and the slot went with it, within the grace plus the turn's own
      // construction — far below the 20 s this test allows.
      expect(released()).toBe(1);
      expect(Date.now() - startedAt).toBeLessThan(15_000);
      // Said so, in the same shape as the session-abort case.
      const warned = warnSpy.mock.calls.map((c) => (c as unknown[])[0]);
      expect(warned).toContain("Pi chat MCP close did not settle — tearing the turn down anyway");
      // And the turn is whole: the wedged close cost it nothing.
      expect(outcome).toEqual({ finishReason: "stop", answerText: ANSWER });
      expect(turnEnd(entries)).toMatchObject({ finish_reason: "stop" });
    } finally {
      logger.warn = originalWarn;
      await real?.close();
    }
  }, 20_000);

  it("logs the turn's construction timings once, every phase a number", async () => {
    // Where a turn's fixed cost goes is invisible without this line: the
    // handshake, the SDK import, the projection, the runtime, the loader, the
    // session, and how long the model then took to answer at all. One entry
    // per turn, keyed by session; on the happy path every phase was reached.
    const infoSpy = mock(() => {});
    const originalInfo = logger.info;
    logger.info = infoSpy as unknown as typeof logger.info;
    try {
      await runTurn(() => "loopback-timings");
    } finally {
      logger.info = originalInfo;
    }

    const lines = infoSpy.mock.calls.filter(
      (c) => (c as unknown[])[0] === "chat turn construction",
    );
    expect(lines).toHaveLength(1);
    const fields = (lines[0] as unknown[])[1] as Record<string, unknown>;
    for (const key of [
      "mcpHandshakeMs",
      "sdkLoadMs",
      "projectionMs",
      "runtimeMs",
      "loaderMs",
      "sessionMs",
      "constructionMs",
      "firstDeltaMs",
    ]) {
      expect(typeof fields[key]).toBe("number");
      expect(fields[key] as number).toBeGreaterThanOrEqual(0);
    }
    expect(fields).toHaveProperty("chatSessionId", "chs_live");
    // The model's first event comes after the prompt was issued, which comes
    // after construction — the ordering the numbers must reflect.
    expect(fields.firstDeltaMs as number).toBeGreaterThanOrEqual(fields.constructionMs as number);
  }, 30_000);

  it("sends the model byte-identical requests from a cached surface, without a handshake", async () => {
    // The cache must be invisible to the model: the server instructions land at
    // the same place in the system prompt and the tools are the same bytes, so
    // the provider's prompt cache hits across the miss → hit boundary.
    mcpSurface = {
      instructions: "Stub platform instructions.\n\n## Operation index\n## Agents\nlistAgents",
      tools: [
        {
          name: "search",
          description: "Search the stub's operations.",
          inputSchema: { type: "object", properties: { query: { type: "string" } } },
        },
      ],
    };
    const turn = { surfaceKey: `engine-live:${crypto.randomUUID()}` };
    capture.bodies.length = 0;
    mcpConnects = 0;

    await runTurn(() => "bearer-miss", undefined, undefined, turn);
    await runTurn(() => "bearer-hit", undefined, undefined, turn);

    expect(mcpConnects).toBe(1);
    expect(capture.bodies).toHaveLength(2);
    expect(capture.bodies[0]).toContain("Stub platform instructions.");
    expect(capture.bodies[0]).toContain("Search the stub's operations.");
    expect(capture.bodies[1]).toBe(capture.bodies[0]!);
  }, 30_000);

  it("carries the caller's fetch all the way into the MCP transport", async () => {
    // The route→engine hop is asserted in `chat-stream-handler.test.ts`, which
    // probes `input.platformMcp.fetch`. The two hops AFTER it — engine →
    // `buildPlatformMcpTools`, and that → `createMcpHttpClient` — were only
    // ever evaluated on their falsy branch, because every fixture in this file
    // built `platformMcp` without a `fetch`. Dropping the fetch on either hop
    // left the whole suite green while production silently went back to opening
    // real loopback TCP connections per turn — and kept using them for every
    // `tools/call` after the handshake, since the override lives for the
    // client's whole lifetime.
    const seen: string[] = [];
    const recording = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = requestOf(input, init);
      seen.push(request.url);
      return fetch(request);
    }) as typeof fetch;

    const { entries } = await runTurn(() => "bearer-mcp-fetch", undefined, recording);

    // It reached the transport: the handshake and the tool listing both went
    // through the injected fetch rather than the global one.
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((u) => u.includes("/api/mcp/"))).toBe(true);
    // And the turn still completed, so the injection is not merely observed —
    // it is what actually served the handshake.
    expect(turnEnd(entries)).toMatchObject({ finish_reason: "stop" });
  }, 30_000);

  describe("how a call is shown", () => {
    const INVOKE: StubSurface["tools"][number] = {
      name: "invoke_operation",
      description: "Invoke one of the stub's operations.",
      inputSchema: { type: "object", properties: { operation_id: { type: "string" } } },
    };
    const OPERATION = { call: "operation", method: "GET", tag: "Agents" };
    const answered = (presentation: unknown) => ({
      content: [{ type: "text", text: "{}" }],
      _meta: { [TOOL_PRESENTATION_META_KEY]: presentation },
    });
    /** One call of `invoke_operation`, the platform answering through `answer`. */
    async function turnCalling(
      answer: (
        extra: AppstrateRequestExtra,
        callStored: () => Promise<boolean>,
      ) => Promise<unknown>,
    ) {
      capture.bodies.length = 0;
      mcpSurface = { tools: [INVOKE], streams: true };
      providerScript = (step) =>
        step === 1
          ? {
              id: "call_shown",
              name: "invoke_operation",
              arguments: `{"operation_id":"listAgents"}`,
            }
          : undefined;
      const stored = Promise.withResolvers<boolean>();
      // Whether the turn stores the message that makes the call within a second.
      const callStored = () => Promise.race([stored.promise, Bun.sleep(1_000).then(() => false)]);
      mcpAnswer = (_name, _args, extra) => answer(extra, callStored);
      const { entries } = await runTurn(() => "bearer-shown", undefined, undefined, {
        sink: (base) => ({
          ...base,
          append: (entry) => {
            if (toolCalls([entry]).length > 0) stored.resolve(true);
            return base.append(entry);
          },
        }),
      });
      expect(turnEnd(entries)).toMatchObject({ finish_reason: "stop" });
      return { call: toolCalls(entries)[0], response: toolResponses(entries)[0] };
    }
    const announce = (extra: AppstrateRequestExtra, presentation: unknown) =>
      extra.sendNotification({
        method: "notifications/progress",
        params: {
          progressToken: extra._meta!.progressToken!,
          progress: 0,
          _meta: { [TOOL_PRESENTATION_META_KEY]: presentation },
        },
      });

    it("stamps the call as the platform announces it, while the call still runs", async () => {
      let storedWhileRunning: boolean | undefined;
      const { call, response } = await turnCalling(async (extra, callStored) => {
        await announce(extra, OPERATION);
        storedWhileRunning = await callStored();
        return answered(OPERATION);
      });
      expect(storedWhileRunning).toBe(true);
      expect(call).toMatchObject({ id: "call_shown", presentation: OPERATION });
      expect(response).toMatchObject({ presentation: OPERATION });
    }, 30_000);

    it("stores the call unstamped when only its result will say, which then carries it", async () => {
      let storedWhileRunning: boolean | undefined;
      const { call, response } = await turnCalling(async (extra, callStored) => {
        await announce(extra, null);
        storedWhileRunning = await callStored();
        return answered(OPERATION);
      });
      expect(storedWhileRunning).toBe(true);
      expect(call).not.toHaveProperty("presentation");
      expect(response).toMatchObject({ presentation: OPERATION });
    }, 30_000);

    it("stores unstamped, once it ended, a call nothing announced", async () => {
      const { call, response } = await turnCalling(async () => answered(OPERATION));
      expect(call).not.toHaveProperty("presentation");
      expect(response).toMatchObject({ id: "call_shown", presentation: OPERATION });
    }, 30_000);
  });

  describe("a tool result too large for the model's context", () => {
    const NEEDLE = "NEEDLE-42 sits on this line";
    /** 200 KiB of rows, the needle in the middle: far over the turn's inline budget. */
    const LARGE = Array.from({ length: 4_000 }, (_, i) =>
      i === 2_000 ? NEEDLE : `row ${String(i).padStart(4, "0")} ${"x".repeat(40)}`,
    ).join("\n");
    const LINK = /appstrate:\/\/tool-output\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+/;
    const SEARCH: StubSurface["tools"][number] = {
      name: "search",
      description: "Search the stub's operations.",
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
    };
    const call = (step: number, name: string, args: unknown): ConnectorCall => ({
      id: `call_large_${step}`,
      name,
      arguments: JSON.stringify(args),
    });

    it("links it, lets the model read it by pattern, and keeps nothing once the stream drains", async () => {
      capture.bodies.length = 0;
      mcpSurface = { tools: [SEARCH] };
      mcpAnswer = () => ({ content: [{ type: "text", text: LARGE }] });
      let keptDuringTurn = 0;
      providerScript = (step, body) => {
        if (step === 1) return call(step, "search", { query: "rows" });
        if (step === 2) {
          keptDuringTurn = largeResults.bytesUsed();
          return call(step, "read_resource", { uri: body.match(LINK)![0], pattern: "NEEDLE-42" });
        }
        return undefined;
      };

      const { entries } = await runTurn(() => "bearer-large");

      expect(turnEnd(entries)).toMatchObject({ finish_reason: "stop" });
      expect(capture.bodies).toHaveLength(3);
      // The model saw the link notice, never the 200 KiB.
      expect(capture.bodies[1]).toContain(
        "Result too large to show inline, kept at appstrate://tool-output/",
      );
      expect(capture.bodies[1]).not.toContain(NEEDLE);
      // Its pattern read came back with the matching line.
      expect(capture.bodies[2]).toContain(NEEDLE);
      expect(keptDuringTurn).toBeGreaterThanOrEqual(LARGE.length);
      // The turn's links went with it.
      expect(largeResults.bytesUsed()).toBe(0);
    }, 30_000);

    it("follows the room the model's context has: a long turn, a full context, its summary", async () => {
      capture.bodies.length = 0;
      mcpSurface = { tools: [SEARCH] };
      // 5 000 estimated tokens a result, 22 of them before the context is reported full.
      mcpAnswer = () => ({ content: [{ type: "text", text: "r".repeat(17_500) }] });
      const FULL = 23;
      const SUMMARY = FULL + 1;
      providerScript = (step) =>
        step <= FULL || step === SUMMARY + 1 ? call(step, "search", { query: "rows" }) : undefined;
      anthropicCompletion = (n) => ({ input: n === FULL ? 124_500 : 30_000, output: 4 });

      const { entries } = await runTurn(() => "bearer-room", undefined, undefined, {
        model: { ...orgModel(), apiShape: "anthropic-messages", pi_provider: "anthropic" },
      });

      expect(turnEnd(entries)).toMatchObject({ finish_reason: "stop" });
      expect(stepsOf(entries, "compaction")).toHaveLength(1);
      const KEPT = "Result too large to show inline";
      expect(capture.bodies).toHaveLength(SUMMARY + 2);
      expect(capture.bodies[FULL - 1]).not.toContain(KEPT);
      expect(capture.bodies[SUMMARY]!.split(KEPT)).toHaveLength(2);
      // The read after the summary is shown: still the one notice.
      expect(capture.bodies[SUMMARY + 1]!.split(KEPT)).toHaveLength(2);
    }, 30_000);

    it("releases a stopped turn's links", async () => {
      capture.bodies.length = 0;
      mcpSurface = { tools: [SEARCH] };
      mcpAnswer = () => ({ content: [{ type: "text", text: LARGE }] });
      const stop = new AbortController();
      let keptDuringTurn = 0;
      providerScript = (step) => {
        if (step === 1) return call(step, "search", { query: "rows" });
        keptDuringTurn = largeResults.bytesUsed();
        stop.abort();
        return undefined;
      };

      await runTurn(() => "bearer-large-stop", stop.signal);

      expect(stop.signal.aborted).toBe(true);
      expect(keptDuringTurn).toBeGreaterThanOrEqual(LARGE.length);
      expect(largeResults.bytesUsed()).toBe(0);
    }, 30_000);

    it("cuts it with a note when the chat's pool is full, and the turn ends normally", async () => {
      capture.bodies.length = 0;
      mcpSurface = { tools: [SEARCH] };
      mcpAnswer = () => ({ content: [{ type: "text", text: LARGE }] });
      providerScript = (step) => (step === 1 ? call(step, "search", { query: "rows" }) : undefined);
      const tiny = createLargeResultStore({
        maxBytesPerOwner: 16 * 1024 * 1024,
        maxTotalBytes: 1024,
      });
      const tinyTurn = openTurnLargeResults(
        { orgId: "org_live", userId: "user_live" },
        { store: tiny },
      );

      try {
        const { result } = await recordingWarnAndError(() =>
          runTurn(() => "bearer-large-full", undefined, undefined, {
            buildMcpTools: (opts) => buildPlatformMcpTools({ ...opts, largeResults: tinyTurn }),
          }),
        );

        expect(turnEnd(result.entries)).toMatchObject({ finish_reason: "stop" });
        expect(errored(result.entries)).toBe(false);
        expect(capture.bodies[1]).toContain("spill unavailable: blob store full");
        expect(capture.bodies[1]).not.toContain("kept at appstrate://tool-output/");
        expect(tiny.bytesUsed()).toBe(0);
      } finally {
        tinyTurn.release();
      }
    }, 30_000);

    it("refuses a link to a tool that finishes after its turn ended, and keeps nothing", async () => {
      // A result received before the stop, whose finish still awaits the record of the spaces it
      // read when the turn ends: it links after the turn released its links, or not at all.
      capture.bodies.length = 0;
      mcpSurface = {
        tools: [
          {
            ...SEARCH,
            inputSchema: {
              type: "object",
              properties: { query: { type: "string" }, space_id: { type: "string" } },
            },
          },
        ],
      };
      mcpAnswer = () => ({
        content: [{ type: "text", text: LARGE }],
        structuredContent: { searched_spaces: ["spc_live"] },
      });
      providerScript = (step) => (step === 1 ? call(step, "search", { query: "rows" }) : undefined);
      const stop = new AbortController();
      let openTouch!: () => void;
      const touched = new Promise<void>((resolve) => (openTouch = resolve));
      let late: Promise<unknown> | undefined;
      const buildMcpTools: NonNullable<PiChatInput["buildMcpTools"]> = async (opts) => {
        const built = await buildPlatformMcpTools({
          ...opts,
          organization: {
            ...opts.organization,
            touch: async () => {
              stop.abort();
              await touched;
            },
          },
        });
        type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
        return {
          ...built,
          extensionFactories: built.extensionFactories.map(
            (factory) => (pi: ExtensionAPI) =>
              factory(
                Object.create(pi, {
                  registerTool: {
                    value: (tool: Tool) =>
                      pi.registerTool({
                        ...tool,
                        execute: (...args: Parameters<Tool["execute"]>) => {
                          const running = tool.execute(...args);
                          if (tool.name === "search") {
                            late = running.then(
                              () => "finished",
                              (err: unknown) => err,
                            );
                          }
                          return running;
                        },
                      }),
                  },
                }) as ExtensionAPI,
              ),
          ),
        };
      };

      try {
        await runTurn(() => "bearer-large-late", stop.signal, undefined, {
          buildMcpTools,
          windDownGraceMs: 100,
        });
      } finally {
        openTouch();
      }

      expect(stop.signal.aborted).toBe(true);
      const outcome = await late;
      expect(outcome).toBeInstanceOf(Error);
      expect(String(outcome)).toContain("This chat turn has ended");
      expect(largeResults.bytesUsed()).toBe(0);
    }, 30_000);

    it("releases a turn's links when its construction fails", async () => {
      const store = largeResults;
      const opened = spyOn(store, "open");
      const disposed = spyOn(store, "dispose");
      try {
        const { entries, outcome } = await runTurn(() => "bearer-unbuilt", undefined, undefined, {
          buildMcpTools: async () => {
            throw new Error("platform MCP unavailable");
          },
        });
        // A failure is a recorded step: the turn never rejects.
        expect(outcome.finishReason).toBe("error");
        expect(errored(entries)).toBe(true);
        expect(opened).toHaveBeenCalledTimes(1);
        expect(disposed).toHaveBeenCalledTimes(1);
        expect(disposed.mock.calls[0]![0]).toEqual(opened.mock.calls[0]![0]);
      } finally {
        opened.mockRestore();
        disposed.mockRestore();
      }
    });

    it("asks the platform for no tool list on a turn served from the cached surface", async () => {
      mcpSurface = { tools: [SEARCH] };
      mcpAnswer = () => ({ content: [{ type: "text", text: "two operations" }] });
      const turn = { surfaceKey: `engine-live-list:${crypto.randomUUID()}` };
      mcpToolLists = 0;
      await runTurn(() => "bearer-list-miss", undefined, undefined, turn);
      expect(mcpToolLists).toBe(1);

      // The cached turn calls a tool, so its client connects lazily: it still lists nothing.
      capture.bodies.length = 0;
      providerScript = (step) => (step === 1 ? call(step, "search", { query: "x" }) : undefined);
      const { entries } = await runTurn(() => "bearer-list-hit", undefined, undefined, turn);

      expect(turnEnd(entries)).toMatchObject({ finish_reason: "stop" });
      expect(capture.bodies[1]).toContain("two operations");
      expect(mcpToolLists).toBe(1);
    }, 30_000);
  });

  /** A turn whose first step is summarized, each of its entries answered for after `stored`. */
  const summarizedTurn = (stored: () => Promise<void>, stop?: AbortSignal) => {
    capture.bodies.length = 0;
    mcpSurface = { tools: [{ name: "read", inputSchema: { type: "object", properties: {} } }] };
    // Alone more than the 20,000 tokens Pi keeps, and over the threshold: summarized up to it.
    providerScript = (step) =>
      step === 1
        ? { text: "x".repeat(82_000), calls: [{ id: "call_1", name: "read", arguments: "{}" }] }
        : undefined;
    anthropicCompletion = (n) => ({ input: n === 1 ? 124_500 : 1_000, output: 4 });
    return runTurn(() => "slow", stop, undefined, {
      model: { ...orgModel(), apiShape: "anthropic-messages", pi_provider: "anthropic" },
      sink: (base) => ({
        ...base,
        append: async (...entry) => {
          const position = await base.append(...entry);
          await stored();
          return position;
        },
      }),
    });
  };

  it("names the entry a summary keeps from when the store has yet to answer for it", async () => {
    const { stored } = await summarizedTurn(() => Bun.sleep(150));
    const [compaction] = stepsOf(stored, "compaction") as unknown as [
      { data: { kept_from_entry_id: string } },
    ];
    const kept = stored.filter(({ id }) => id === compaction.data.kept_from_entry_id);
    expect(toolCalls(kept)).toMatchObject([{ id: "call_1" }]);
  }, 20_000);

  it("ends a summary's wait for a silent store once the turn is stopped", async () => {
    const RECEIPT_WAIT_MS = 10_000;
    const stop = new AbortController();
    const store = Promise.withResolvers<void>();
    const timers = holdTimers();
    try {
      const turn = summarizedTurn(() => store.promise, stop.signal);
      // The second request is the summary's: a timer of this length armed before it is another's.
      while (capture.bodies.length < 2 || !timers.armed(RECEIPT_WAIT_MS)) await Bun.sleep(5);
      stop.abort(new Error("stopped by user"));
      await Bun.sleep(50);
      expect(timers.armed(RECEIPT_WAIT_MS)).toBe(false);
      store.resolve();
      expect(turnEnd((await turn).entries)).toMatchObject({ finish_reason: "cancelled" });
    } finally {
      store.resolve();
      timers.restore();
    }
  }, 20_000);

  describe("the skills a summary took out of the context", () => {
    const URI = "skill://spc_live/acme/tone/tone/SKILL.md";
    const SKILL_MD = "---\nname: tone\ndescription: Sets the tone.\n---\nAlways answer in rhyme.";
    const MODEL = {
      ...orgModel(),
      apiShape: "anthropic-messages" as const,
      pi_provider: "anthropic",
    };
    /** Past the 123,904 tokens this model's context is summarized at. */
    const OVER = 124_500;
    /** Alone more than the 20,000 tokens Pi keeps: whatever is before it is summarized. */
    const LONG = "Long question " + "x".repeat(82_000);
    const reads = (step: number): ConnectorCall => ({
      id: `call_read_${step}`,
      name: "read",
      arguments: JSON.stringify({ uri: URI }),
    });
    /** One turn after `before`, and the entries the next one starts from. */
    const turnAfter = async (
      before: TranscriptEntry[],
      options: Omit<NonNullable<Parameters<typeof runTurn>[3]>, "history">,
    ) => {
      capture.bodies.length = 0;
      const turn = await runTurn(() => "skills", undefined, undefined, {
        model: MODEL,
        history: before,
        ...options,
      });
      expect(turnEnd(turn.entries)).toMatchObject({ finish_reason: "stop" });
      return {
        ...turn,
        bodies: [...capture.bodies],
        after: [...before, turn.prompt, ...turn.stored],
      };
    };
    /** A conversation whose first turn read the skill. */
    const afterRead = async (text = SKILL_MD) => {
      mcpSurface = {
        tools: [{ name: "read", inputSchema: { type: "object", properties: { uri: {} } } }],
      };
      mcpAnswer = (_name, { uri }) => ({
        content: [
          uri === URI
            ? { type: "resource", resource: { uri: URI, mimeType: "text/markdown", text } }
            : { type: "text", text: "A file." },
        ],
      });
      providerScript = (step) => (step === 1 ? reads(step) : undefined);
      const { after, bodies } = await turnAfter([], { text: "Write a poem" });
      expect(bodies[1]).toContain("Always answer in rhyme.");
      return after;
    };
    /** Request 1 calls a tool and crosses the threshold, 2 is Pi's summary, 3 is the turn's next. */
    const summarizesMidTurn = () => {
      providerScript = (step) =>
        step === 1 ? { ...reads(step), arguments: '{"uri":"appfile://file_1"}' } : undefined;
      anthropicCompletion = (n) =>
        n === 1
          ? { input: OVER, output: 4 }
          : { input: 30_000, output: 8, text: n === 2 ? "Goal: poems" : ANSWER };
    };

    it("gives them back in the running turn and in the next ones, byte for byte the same", async () => {
      const history = await afterRead();
      summarizesMidTurn();
      const summarized = await turnAfter(history, { text: LONG });
      expect(summarized.bodies).toHaveLength(3);
      expect(givenBack(summarized.bodies[0]!)).toEqual([]);
      const [given, ...others] = givenBack(summarized.bodies[2]!);
      expect(others).toEqual([]);
      expect(given).toContain(`<skill id="@acme/tone" uri="${URI}">\n${SKILL_MD}\n</skill>`);
      // Right after the summary, before the history it kept.
      const wire = summarized.bodies[2]!;
      expect(wire.indexOf("Goal: poems")).toBeLessThan(wire.indexOf("You loaded these skills"));
      expect(wire.indexOf("You loaded these skills")).toBeLessThan(wire.indexOf("Long question"));
      // The transcript holds the summary as Pi wrote it.
      expect(JSON.stringify(stepsOf(summarized.entries, "compaction"))).not.toContain("rhyme");

      // The next turn loads the skill again: what stands beside the summary does not move.
      anthropicCompletion = undefined;
      providerScript = (step) => (step === 1 ? reads(step) : undefined);
      const reread = await turnAfter(summarized.after, { text: "Go on" });
      expect(reread.bodies.map(givenBack)).toEqual([[given!], [given!]]);
      providerScript = null;
      const later = await turnAfter(reread.after, { text: "Again" });
      expect(givenBack(later.bodies[0]!)).toEqual([given!]);

      // Shown by the system prompt, it is not repeated.
      const pinned = await turnAfter(reread.after, { text: "Pin", systemSkills: ["@acme/tone"] });
      expect(givenBack(pinned.bodies[0]!)).toEqual([]);

      // Nor given back to a turn that reads no skill: it could not load one again.
      const unread = await turnAfter(reread.after, { text: "Off", readsSkills: false });
      expect(unread.bodies[0]).toContain("Goal: poems");
      expect(givenBack(unread.bodies[0]!)).toEqual([]);
    }, 60_000);

    it("names a large one by its URI where a small window has no room for it", async () => {
      const history = await afterRead(SKILL_MD + " Rhyme.".repeat(4_000));
      summarizesMidTurn();
      mcpAnswer = () => ({ content: [{ type: "text", text: "A file." }] });
      // Summarized at 27,904 tokens: some 7,000 are left beside the 20,000 Pi keeps.
      const model = { ...MODEL, contextWindow: 32_000 };
      const { bodies } = await turnAfter(history, { text: LONG, model });
      expect(bodies).toHaveLength(3);
      expect(bodies[2]).not.toContain("Always answer in rhyme.");
      expect(givenBack(bodies[2]!)).toEqual([expect.stringContaining(`\`${URI}\``)]);
    }, 60_000);

    it("gives them back once after a second summary, which never read them", async () => {
      const history = await afterRead();
      summarizesMidTurn();
      const first = await turnAfter(history, { text: LONG });
      summarizesMidTurn();
      const second = await turnAfter(first.after, { text: LONG });
      expect(second.bodies).toHaveLength(3);
      const [given] = givenBack(first.bodies[2]!);
      expect(given).toContain("Always answer in rhyme.");
      expect(second.bodies.map(givenBack)).toEqual([[given!], [], [given!]]);
      expect(second.bodies[1]).toContain("Goal: poems");
      expect(second.bodies[1]).not.toContain("Always answer in rhyme.");
    }, 60_000);

    it("counts them in the context it measures, on the turn and on a replay", async () => {
      const history = await afterRead();
      providerScript = null;
      // The last reply crosses the threshold: Pi summarizes after it, and no request measures it.
      anthropicCompletion = (n) =>
        n === 1 ? { input: OVER, output: 4 } : { input: 20, output: 8, text: "Goal: poems" };
      const info = spyOn(logger, "info").mockImplementation(() => {});
      try {
        const { entries, after } = await turnAfter(history, { text: LONG });
        const [step] = stepsOf(entries, "compaction") as unknown as [
          { data: { tokens_after: number } },
        ];
        const { tokens } = turnEnd(entries)!.context as { tokens: number };
        const rebuilt = async (systemSkills: string[]) => {
          info.mockClear();
          anthropicCompletion = undefined;
          const { bodies } = await turnAfter(after, { text: "Go on", systemSkills });
          const built = info.mock.calls.find(([msg]) => msg === "Pi chat session reconstructed");
          return {
            given: givenBack(bodies[0]!),
            tokens: (built![1] as { contextTokens: number }).contextTokens,
          };
        };
        const given = await rebuilt([]);
        const weight = Math.ceil(given.given[0]!.length / 4);
        expect(weight).toBeGreaterThan(40);
        expect(tokens - step.data.tokens_after).toBe(weight);
        expect(given.tokens - (await rebuilt(["@acme/tone"])).tokens).toBe(weight);
      } finally {
        info.mockRestore();
      }
    }, 60_000);
  });
});

describe("the run tools of a turn", () => {
  const named = (name: string) => ({ name, inputSchema: { type: "object" as const } });
  const text = { type: "string" };

  const run = agentRun;
  const input = agentInputOf;

  type Call = [tool: "start_run" | "continue_run" | "search", args: Record<string, unknown>];

  /**
   * One turn whose model makes `steps`, one message each: what it launched, read and touched, what
   * each call returned, what it stored.
   */
  async function turnOf(
    steps: (Call | { text?: string; calls: Call[] })[],
    {
      runs,
      agentInput,
      detailRefusal,
      launchRefusal,
      outcomes,
      ...turn
    }: NonNullable<Parameters<typeof runPlatform>[0]> &
      Pick<
        NonNullable<Parameters<typeof runTurn>[3]>,
        "text" | "files" | "wokenBy" | "inlineRunModel"
      > = {},
  ) {
    capture.bodies.length = 0;
    mcpSurface = { tools: [named("search"), START_RUN, named("read")] };
    const messages = steps.map((step) => (Array.isArray(step) ? { calls: [step] } : step));
    providerScript = (step) => {
      const message = messages[step - 1];
      return (
        message && {
          ...message,
          calls: message.calls.map(([name, args], at) => ({
            id: `call_${step}_${at}`,
            name,
            arguments: JSON.stringify(args),
          })),
        }
      );
    };
    const platform = runPlatform({
      runs,
      agentInput,
      detailRefusal,
      launchRefusal,
      outcomes,
    });
    const { entries, outcome } = await runTurn(() => "run-tools", undefined, platform.fetch, {
      ...turn,
      organization: platform.organization,
    });
    expect(errored(entries)).toBe(false);
    const responses = toolResponses(entries).map(
      (part) => part.response as { content: { text: string }[]; shownToUser?: true },
    );
    const results = responses.map(({ content }): Record<string, unknown> => {
      const answer = content[0]!.text;
      // The loop's own refusal of a call that breaks its tool's schema is prose.
      return answer.startsWith("{") ? JSON.parse(answer) : { refused: answer };
    });
    expect(results).toHaveLength(messages.flatMap(({ calls }) => calls).length);
    const { launches, details, touched } = platform;
    return { launches, details, touched, results, responses, entries, outcome };
  }

  const toBrand: Call = ["continue_run", { agent: "brand", answer_to: "you" }];

  it("declares continue_run right after start_run, and only with it", async () => {
    const { results } = await turnOf([]);
    expect(results).toEqual([]);
    const declared = () =>
      (
        JSON.parse(capture.bodies[0]!) as {
          tools: {
            function: {
              name: string;
              description: string;
              parameters: { properties: Record<string, { description?: string }> };
            };
          }[];
        }
      ).tools.map((tool) => tool.function);
    expect(declared().map(({ name }) => name)).toEqual([
      "search",
      "start_run",
      "continue_run",
      "read",
      "read_resource",
    ]);
    expect(declared()[1]!.parameters).toMatchObject({
      properties: { answer_to: { enum: ["user", "you"] } },
      required: ["kind", "answer_to"],
    });
    expect(declared()[2]!.parameters).toMatchObject({ required: ["agent", "answer_to"] });

    // Chosen by trials with a real model: a change has to be tried again.
    expect(declared()[2]!.description).toBe(
      "Continue the last run of an agent of this conversation. Without `message`, the user's last message is sent to it word for word. The files attached to that message go with it either way. When their message answers two agents, call both at once, each with its part: `answer_to` is `user` for both, or `you` if the message also asks you something.",
    );
    const ANSWER_TO =
      "`user`: the user reads the agent's answer as it is and your turn ends there: you can write nothing more, and a question of theirs that you gave to no agent stays unanswered. It suits several agents called together too, and what must be explained (a failed run, a missing connection, a file the agent was not given) comes back to you all the same. `you`: the answer comes back to you and you go on. Never choose it only to present the answer: choose it when the user's message also asks you something, when another agent needs this answer, or when you are trying the agent yourself.";
    expect(declared()[2]!.parameters.properties.answer_to!.description).toBe(ANSWER_TO);
    expect(declared()[1]!.parameters.properties.answer_to!.description).toBe(ANSWER_TO);

    capture.bodies.length = 0;
    mcpSurface = { tools: [named("search"), named("read")] };
    await runTurn(() => "no-run-tools");
    expect(declared().map(({ name }) => name)).toEqual(["search", "read", "read_resource"]);
  }, 30_000);

  it("continues the last run in its space, at its version, with the user's text to the letter", async () => {
    const written = "  Plus sobre :\n\n\t- le bleu  \n- le titre\n ";
    const { launches, details, touched, results } = await turnOf([toBrand], {
      runs: [run("run_1")],
      text: written,
    });
    expect(launches).toEqual([
      {
        url: "/api/agents/@acme/brand/run?version=1.2.0",
        space: "spc_other",
        body: { input: { message: written }, previous_response_id: "run_1" },
      },
    ]);
    expect(details).toEqual([
      { url: "/api/packages/agents/@acme/brand?version=1.2.0", space: "spc_other" },
    ]);
    expect(touched).toEqual(["spc_other"]);
    expect(results[0]).toMatchObject({
      id: "run_new_1",
      packageId: "@acme/brand",
      status: "success",
      done: true,
      result: { message: "Answer of run_new_1" },
    });
  }, 30_000);

  it("reads a skill the user named as its label, and leaves out the agent they named", async () => {
    const { launches } = await turnOf([toBrand], {
      runs: [run("run_1")],
      text: ":agent[Brand]{name=run-brand}Suis :skill[Ton]{name=@acme/tone}\nmerci",
    });
    expect(launches[0]!.body).toMatchObject({ input: { message: "Suis /Ton\nmerci" } });
  }, 30_000);

  it("sends `message` in place of the user's text", async () => {
    const { launches } = await turnOf(
      [["continue_run", { agent: "brand", message: "Only this.\n", answer_to: "user" }]],
      {
        runs: [run("run_1")],
        text: "Ask brand this, then tell me the time",
        files: [fileOf("pdf")],
      },
    );
    expect(launches[0]!.body).toMatchObject({ input: { message: "Only this.\n" } });
  }, 30_000);

  it("continues the right run after another agent, and after a new task", async () => {
    const start = (name: string): Call => [
      "start_run",
      { kind: "agent", scope: "@acme", name, answer_to: "you", space_id: "spc_other" },
    ];
    const { launches } = await turnOf(
      [
        toBrand,
        ["continue_run", { agent: "legal", answer_to: "you" }],
        toBrand,
        start("brand"),
        toBrand,
      ],
      { runs: [run("run_brand"), run("run_legal", { packageId: "@acme/legal" })] },
    );
    expect(
      launches.map(({ url, body }) => [
        url.split("/")[4],
        (body as { previous_response_id?: string } | null)?.previous_response_id,
      ]),
    ).toEqual([
      ["brand", "run_brand"],
      ["legal", "run_legal"],
      ["brand", "run_new_1"],
      ["brand", undefined],
      ["brand", "run_new_4"],
    ]);
  }, 30_000);

  it("asks for the full name when two agents share one, and takes it", async () => {
    const { launches, results } = await turnOf(
      [toBrand, ["continue_run", { agent: "@acme/brand", answer_to: "you" }]],
      { runs: [run("run_1"), run("run_2", { packageId: "@other/brand" })] },
    );
    expect(results[0]).toMatchObject({
      code: "ambiguous_agent_name",
      accepted: ["@acme/brand", "@other/brand"],
    });
    expect(launches).toHaveLength(1);
    expect(launches[0]!.body).toMatchObject({ previous_response_id: "run_1" });
  }, 30_000);

  it("accepts an agent whose other fields are optional, or have a value", async () => {
    const { launches } = await turnOf([toBrand], {
      runs: [run("run_1")],
      agentInput: input(
        {
          message: text,
          note: text,
          tone: { type: "string", default: "neutral" },
          account: text,
          secret: text,
          doc: { type: "string", format: "uri", contentMediaType: "application/pdf" },
        },
        {
          required: ["message", "tone", "account", "secret", "doc"],
          values: { account: "main" },
          locked: ["secret"],
        },
      ),
    });
    expect(launches).toHaveLength(1);
  }, 30_000);

  const withStartRun = {
    start_run: {
      kind: "agent",
      scope: "@acme",
      name: "brand",
      version: "1.2.0",
      previous_response_id: "run_1",
      space_id: "spc_other",
      answer_to: "you",
    },
  };
  type Refusal = [
    label: string,
    code: string,
    args: Record<string, unknown>,
    turn: Parameters<typeof turnOf>[1],
    more?: Record<string, unknown>,
  ];
  const REFUSALS: Refusal[] = [
    ["an agent the conversation ran no run of", "no_run_to_continue", { agent: "legal" }, {}],
    [
      "a last run still going",
      "previous_run_not_finished",
      {},
      { runs: [run("run_0"), run("run_1", { status: "running" })] },
    ],
    [
      "an agent that takes no message",
      "agent_has_no_message_input",
      {},
      { agentInput: input({ topic: text }) },
      withStartRun,
    ],
    [
      "an agent that requires another field",
      "agent_requires_other_input",
      { message: "Go on" },
      {
        agentInput: input(
          { message: text, topic: text },
          { required: ["topic"], values: {}, locked: [] },
        ),
      },
      withStartRun,
    ],
    ["a file with no text", "missing_argument", {}, { text: "", files: [fileOf("pdf")] }],
    ["a turn the end of a run opened", "missing_argument", {}, { wokenBy: "A run ended." }],
    [
      "a turn a new connection opened",
      "missing_argument",
      {},
      { text: "Gmail is connected.", files: [{ type: "integration_resumed", name: "Gmail" }] },
    ],
    [
      "a file beside the text",
      "attached_file_not_sent",
      {},
      { text: "Lis ce contrat", files: [fileOf("pdf")] },
      withStartRun,
    ],
  ];
  it.each(REFUSALS)(
    "refuses %s (%s), launching and touching nothing",
    async (...row) => {
      const [, code, args, turn, more = {}] = row;
      const { launches, touched, results } = await turnOf(
        [["continue_run", { agent: "brand", answer_to: "you", ...args }]],
        { runs: [run("run_1")], ...turn },
      );
      expect(results[0]).toMatchObject({ code, error: expect.any(String), ...more });
      expect(launches).toEqual([]);
      expect(touched).toEqual([]);
    },
    30_000,
  );

  it.each([
    ["answer_to", { agent: "brand" }],
    ["answer_to", { agent: "brand", answer_to: "me" }],
    ["agent", { answer_to: "you" }],
    ["space_id", { agent: "brand", answer_to: "you", space_id: "spc_live" }],
  ])(
    "refuses a call its schema does not take (%s): %j",
    async (said, args) => {
      const { launches, touched, results } = await turnOf([["continue_run", args]], {
        runs: [run("run_1")],
      });
      expect(results[0]!.refused).toStartWith('Validation failed for tool "continue_run"');
      expect(results[0]!.refused).toContain(said);
      expect([launches, touched]).toEqual([[], []]);
    },
    30_000,
  );

  describe("an inline run", () => {
    const composed = {
      display_name: "Relevé",
      dependencies: { integrations: { "@acme/gmail": "^1.0.0" } },
      input: { schema: { type: "object" } },
      output: { schema: { type: "object" } },
    };
    const inlineRun = (over: Partial<NonNullable<AgentRun["inline"]>> = {}) =>
      run("run_1", {
        packageId: "@inline/r-1",
        versionRef: "draft",
        inline: {
          manifest: composed,
          modelId: "model_a",
          generation: { reasoning_level: "high" },
          connectionOverrides: { "@acme/gmail": ["conn_1"] },
          ...over,
        },
      });
    const offered = {
      field: "integrations.@acme/gmail",
      code: "not_connected",
      connect_url: "https://app.test/connect?token=t",
    };
    const toReleve = (more: Record<string, unknown> = {}): Call => [
      "continue_run",
      { agent: "Relevé", answer_to: "user", ...more },
    ];

    it("goes on as it was composed, with the user's text as its prompt and their files", async () => {
      const { launches, details, touched, responses } = await turnOf([toReleve()], {
        runs: [inlineRun()],
        text: "Et en juillet ?\n",
        files: [fileOf("pdf")],
      });
      expect(launches).toEqual([
        {
          url: "/api/runs/inline",
          space: "spc_other",
          body: expect.objectContaining({
            prompt: "Et en juillet ?\n",
            context_files: [(fileOf("pdf") as { uri: string }).uri],
            previous_response_id: "run_1",
            modelId: "model_a",
            generation: { reasoning_level: "high" },
            connection_overrides: { "@acme/gmail": ["conn_1"] },
          }),
        },
      ]);
      const { manifest } = launches[0]!.body as { manifest: Record<string, unknown> };
      expect(manifest).toMatchObject({
        display_name: "Relevé",
        dependencies: composed.dependencies,
      });
      // The files of this message come beside it; an answer the user reads as it is is a text.
      expect(manifest).not.toHaveProperty("input");
      expect(manifest).not.toHaveProperty("output");
      // It has no input of its own to read.
      expect(details).toEqual([]);
      expect(touched).toEqual(["spc_other"]);
      expect(responses[0]!.shownToUser).toBe(true);
    }, 30_000);

    it("keeps its `output` when its answer comes back, and takes `message` as its prompt", async () => {
      const { launches } = await turnOf([toReleve({ answer_to: "you", message: "Only July." })], {
        runs: [inlineRun({ modelId: null, generation: null, connectionOverrides: null })],
      });
      const body = launches[0]!.body as Record<string, unknown>;
      expect(body).toMatchObject({ prompt: "Only July.", manifest: { output: composed.output } });
      for (const absent of ["modelId", "generation", "connection_overrides", "context_files"]) {
        expect(body).not.toHaveProperty(absent);
      }
    }, 30_000);

    it("runs on the model the user chose for inline runs, over the one it ran on", async () => {
      const { launches } = await turnOf([toReleve()], {
        runs: [inlineRun()],
        inlineRunModel: { modelId: "model_chosen" },
      });
      const body = launches[0]!.body as Record<string, unknown>;
      expect(body).toMatchObject({ modelId: "model_chosen" });
      expect(body).not.toHaveProperty("generation");
    }, 30_000);

    it.each([
      ["still going", "previous_run_not_finished", { status: "running" }],
      [
        "whose details were purged",
        "previous_run_context_unavailable",
        { inline: { ...inlineRun().inline!, manifest: {} } },
      ],
    ] as const)(
      "is not continued %s (%s)",
      async (_, code, over) => {
        const { launches, touched, results } = await turnOf([toReleve({ agent: "@inline/r-1" })], {
          runs: [{ ...inlineRun(), ...over }],
        });
        expect(results[0]).toMatchObject({ code, error: expect.any(String) });
        expect([launches, touched]).toEqual([[], []]);
      },
      30_000,
    );

    it.each([
      ["a model that is gone", 404, "not_found", [], true],
      ["a connection picked that is gone", 409, "missing_integration_connection", [], true],
      ["a connection the user can make", 409, "missing_integration_connection", [offered], false],
      ["a run that went on being purged", 409, "previous_run_context_unavailable", [], false],
      ["a right the user lost", 403, "forbidden", [], false],
    ] as const)(
      "says how to go on from it when the platform refuses %s",
      async (_, status, code, errors, recomposable) => {
        const { launches, responses, results } = await turnOf([toReleve()], {
          runs: [inlineRun()],
          launchRefusal: { status, code, errors },
        });
        expect(launches).toHaveLength(1);
        expect(results[0]).toMatchObject({ status, body: { code } });
        const again = {
          kind: "inline",
          previous_response_id: "run_1",
          space_id: "spc_other",
          answer_to: "user",
        };
        expect(results[0]!.start_run).toEqual(recomposable ? again : undefined);
        const said = JSON.stringify(responses[0]!.content);
        expect(said.includes("composed otherwise")).toBe(recomposable);
      },
      30_000,
    );
  });

  it("sends the user's text when `message` is blank", async () => {
    const { launches } = await turnOf(
      [["continue_run", { agent: "brand", message: " ", answer_to: "you" }]],
      { runs: [run("run_1")], text: "Encore" },
    );
    expect(launches[0]!.body).toMatchObject({ input: { message: "Encore" } });
  }, 30_000);

  it("returns the platform's refusal of a version the user may not read, launching nothing", async () => {
    const { launches, results } = await turnOf([toBrand], {
      runs: [run("run_1", { versionRef: "draft" })],
      detailRefusal: { status: 403, code: "draft_not_writable" },
    });
    expect(results[0]).toMatchObject({ status: 403, body: { code: "draft_not_writable" } });
    expect(launches).toEqual([]);
  }, 30_000);

  it.each(["spc_reader", "spc_gone"])(
    "refuses a run of %s as start_run refuses that space",
    async (spaceId) => {
      const { launches, details, touched, results } = await turnOf(
        [
          toBrand,
          [
            "start_run",
            { kind: "agent", scope: "@acme", name: "brand", answer_to: "you", space_id: spaceId },
          ],
        ],
        { runs: [run("run_1", { spaceId })] },
      );
      expect(results[0]).toHaveProperty(
        "code",
        spaceId === "spc_reader" ? "not_granted" : "unknown_space",
      );
      expect(results[0]).toEqual(results[1]!);
      expect([launches, details, touched]).toEqual([[], [], []]);
    },
    30_000,
  );

  it.each([
    { kind: "agent", scope: "@acme", name: "brand" },
    { kind: "agent", scope: "@acme", name: "brand", answer_to: "me" },
    { kind: "inline", manifest: { display_name: "Demo" }, prompt: "Go" },
  ])(
    "refuses a start_run that does not say who its answer is for: %j",
    async (args) => {
      const { launches, touched, results } = await turnOf([
        ["start_run", { ...args, space_id: "spc_live" }],
      ]);
      expect(results[0]!.refused).toStartWith('Validation failed for tool "start_run"');
      expect([launches, touched]).toEqual([[], []]);
    },
    30_000,
  );

  describe("the files of the user's message", () => {
    const fileField = (contentMediaType: string, more = {}) => ({
      type: "string",
      format: "uri",
      contentMediaType,
      ...more,
    });
    const listField = (contentMediaType: string, more = {}) => ({
      type: "array",
      items: fileField(contentMediaType),
      ...more,
    });
    const takes = (
      fields: Record<string, unknown>,
      doc: { accept?: string; max_size?: number } = {},
      settings?: Parameters<typeof input>[1],
    ) => ({ ...input({ message: text, ...fields }, settings), file_constraints: { doc } });
    const file = (name: string, mime_type: string, size = 1000): UserPart => ({
      type: "file",
      uri: `appfile://file_${name.replace(".", "_")}`,
      mime_type,
      name,
      size,
    });
    const pdf = file("contract.pdf", "application/pdf");
    const PDF_URI = "appfile://file_contract_pdf";
    const annex = file("annex.pdf", "application/pdf");
    const photo = file("photo.png", "image/png");
    const send = (
      agentInput: unknown,
      files: UserPart[],
      args: { message?: string; answer_to?: "user" | "you" } = {},
    ) =>
      turnOf([["continue_run", { agent: "brand", answer_to: "user", ...args }]], {
        runs: [run("run_1")],
        text: "Lis ceci",
        files,
        agentInput,
      });
    const sent = ({ launches }: Awaited<ReturnType<typeof turnOf>>) =>
      launches.map(({ body }) => (body as { input: unknown }).input);

    it.each<[string, unknown, UserPart[], string | string[]]>([
      ["one file", takes({ doc: fileField("application/pdf") }), [pdf], PDF_URI],
      ["one file in a list", takes({ doc: listField("application/pdf") }), [pdf], [PDF_URI]],
      [
        "several files, to the number a list takes",
        takes({ doc: listField("application/pdf", { maxItems: 2 }) }),
        [pdf, annex],
        [PDF_URI, "appfile://file_annex_pdf"],
      ],
      [
        "files of any type",
        takes({ doc: listField("application/octet-stream") }),
        [pdf, photo],
        [PDF_URI, "appfile://file_photo_png"],
      ],
      [
        "a file its extension and its size suit",
        takes({ doc: fileField("*/*") }, { accept: ".docx,.PDF", max_size: 1000 }),
        [pdf],
        PDF_URI,
      ],
      [
        "a file of a family of types",
        takes({ doc: fileField("image/*") }),
        [photo],
        "appfile://file_photo_png",
      ],
      [
        "a file in place of the author's default",
        takes({ doc: fileField("application/pdf", { default: "appfile://file_default" }) }),
        [pdf],
        PDF_URI,
      ],
    ])(
      "puts %s in the agent's only file field, and shows the answer",
      async (_, agentInput, files, doc) => {
        const turn = await send(agentInput, files);
        expect(sent(turn)).toEqual([{ message: "Lis ceci", doc }]);
        expect(turn.results[0]).not.toHaveProperty("files_not_sent");
        expect(turn.responses[0]!.shownToUser).toBe(true);
      },
      30_000,
    );

    it("go with `message` too", async () => {
      const turn = await send(takes({ doc: fileField("application/pdf") }), [pdf], {
        message: "Résume-le",
      });
      expect(sent(turn)).toEqual([{ message: "Résume-le", doc: PDF_URI }]);
      expect(turn.responses[0]!.shownToUser).toBe(true);
    }, 30_000);

    type LeftOut = [
      why: string,
      agentInput: unknown,
      files: UserPart[],
      reasons: Record<string, string>,
      doc?: unknown,
    ];
    const LEFT_OUT: LeftOut[] = [
      ["no file field", takes({}), [pdf], { "contract.pdf": "the agent has no file field" }],
      [
        "two file fields",
        takes({ doc: fileField("application/pdf"), logo: fileField("image/*") }),
        [pdf],
        { "contract.pdf": "the agent has several file fields (`doc`, `logo`)" },
      ],
      [
        "a field the space locks",
        takes(
          { doc: fileField("application/pdf") },
          {},
          { required: [], values: {}, locked: ["doc"] },
        ),
        [pdf],
        { "contract.pdf": "the space sets the agent's file field `doc`" },
      ],
      [
        "a field the space fills",
        takes(
          { doc: fileField("application/pdf") },
          {},
          { required: [], values: { doc: "appfile://file_house" }, locked: [] },
        ),
        [pdf],
        { "contract.pdf": "the space sets the agent's file field `doc`" },
      ],
      [
        "a media type the field does not declare",
        takes({ doc: fileField("application/pdf") }),
        [photo],
        { "photo.png": "`doc` takes `application/pdf` only" },
      ],
      [
        "a type the field does not accept",
        takes({ doc: fileField("application/octet-stream") }, { accept: ".docx" }),
        [pdf],
        { "contract.pdf": "`doc` takes `.docx` only" },
      ],
      [
        "a size over the field's",
        takes({ doc: fileField("application/pdf") }, { max_size: 999 }),
        [pdf],
        { "contract.pdf": "it is over the 999 B `doc` takes" },
      ],
      [
        "two files for one place",
        takes({ doc: fileField("application/pdf") }),
        [pdf, annex],
        {
          "contract.pdf": "`doc` takes 1 at most, and 2 are attached",
          "annex.pdf": "`doc` takes 1 at most, and 2 are attached",
        },
      ],
      [
        "more files than the list takes",
        takes({ doc: listField("*/*", { maxItems: 2 }) }),
        [pdf, annex, photo],
        {
          "contract.pdf": "`doc` takes 2 at most, and 3 are attached",
          "annex.pdf": "`doc` takes 2 at most, and 3 are attached",
          "photo.png": "`doc` takes 2 at most, and 3 are attached",
        },
      ],
      [
        "one file of two that does not suit",
        takes({ doc: fileField("application/pdf") }),
        [photo, pdf],
        { "photo.png": "`doc` takes `application/pdf` only" },
        PDF_URI,
      ],
    ];

    it.each(LEFT_OUT)(
      "refuse the call without `message`: %s",
      async (_, agentInput, files, reasons) => {
        const { launches, touched, results } = await send(agentInput, files, { answer_to: "you" });
        expect(results[0]).toMatchObject({ code: "attached_file_not_sent", ...withStartRun });
        for (const [name, reason] of Object.entries(reasons)) {
          expect(results[0]!.error).toContain(`\`${name}\`: ${reason}`);
        }
        expect([launches, touched]).toEqual([[], []]);
      },
      30_000,
    );

    it.each(LEFT_OUT)(
      "stay behind with `message`, named, the answer going back to the model: %s",
      async (...row) => {
        const [, agentInput, files, reasons, doc] = row;
        const turn = await send(agentInput, files, { message: "Voici l'essentiel" });
        expect(sent(turn)).toEqual([
          { message: "Voici l'essentiel", ...(doc !== undefined && { doc }) },
        ]);
        expect(turn.results[0]).toMatchObject({
          done: true,
          files_not_sent: Object.entries(reasons).map(([name, reason]) => ({ file: name, reason })),
        });
        expect(turn.responses[0]).not.toHaveProperty("shownToUser");
        expect(turn.responses[0]!.content[1]!.text).toStartWith(
          "The user has not read this answer: give it to them whole.",
        );
        expect(turn.outcome.answerText).toBe(ANSWER);
      },
      30_000,
    );

    it("are not placed by start_run, whose input the model fills", async () => {
      const turn = await turnOf(
        [
          [
            "start_run",
            {
              kind: "agent",
              scope: "@acme",
              name: "brand",
              answer_to: "user",
              space_id: "spc_live",
              input: { message: "Go" },
            },
          ],
        ],
        { files: [pdf], agentInput: takes({ doc: fileField("application/pdf") }) },
      );
      expect(sent(turn)).toEqual([{ message: "Go" }]);
      expect(turn.details).toEqual([]);
      expect(turn.results[0]).not.toHaveProperty("files_not_sent");
      expect(turn.responses[0]!.shownToUser).toBe(true);
    }, 30_000);
  });

  describe("an answer the user reads as it is", () => {
    const ask = (agent: string, answer_to: "user" | "you" = "user"): Call => [
      "continue_run",
      { agent, answer_to },
    ];
    const runs = [run("run_1"), run("run_2", { packageId: "@acme/legal" })];
    const NOTE = "The user has read this answer, as the agent wrote it.";
    const UNREAD = "The user has not read this answer: give it to them whole.";
    const inline = (answer_to: "user" | "you", manifest = {}): Call => [
      "start_run",
      {
        kind: "inline",
        manifest: { display_name: "Demo", ...manifest },
        prompt: "Go",
        answer_to,
        space_id: "spc_live",
      },
    ];
    const shown = ({ responses }: Awaited<ReturnType<typeof turnOf>>) =>
      responses.map(({ shownToUser }) => shownToUser === true);

    it.each<[string, Call]>([
      ["continue_run", ask("brand")],
      [
        "start_run",
        [
          "start_run",
          { kind: "agent", scope: "@acme", name: "brand", answer_to: "user", space_id: "spc_live" },
        ],
      ],
      ["start_run of an inline run", inline("user")],
    ])(
      "ends the turn on the answer of a %s, asking the model nothing more",
      async (_tool, call) => {
        const turn = await turnOf([call], { runs });
        expect(capture.bodies).toHaveLength(1);
        expect(
          turn.entries.map((entry) => (entry.kind === "step" ? entry.type : entry.role)),
        ).toEqual(["assistant", "tool", "turn_end"]);
        expect(turnEnd(turn.entries)).toMatchObject({
          finish_reason: "stop",
          step_count: 1,
          tool_step_budget_reached: false,
        });
        expect(turn.outcome).toEqual({
          finishReason: "stop",
          answerText: "Answer of run_new_1",
        });
        const [response] = turn.responses;
        expect(Object.keys(response!).sort()).toEqual(["content", "shownToUser"]);
        expect(response!.shownToUser).toBe(true);
        // The payload stays the first block; the note is the model's alone, with its budget.
        expect(turn.results[0]).toMatchObject({ result: { message: "Answer of run_new_1" } });
        expect(response!.content).toHaveLength(2);
        expect(response!.content[1]!.text).toStartWith(`${NOTE}\n[turn budget]`);
        expect(shownAnswerOf(response)).toBe("Answer of run_new_1");
      },
      30_000,
    );

    it("asks an inline run for a text when the user reads it, for data when the model does", async () => {
      const own = { output: { schema: { type: "object", properties: { n: { type: "number" } } } } };
      const { launches } = await turnOf([inline("you"), inline("you", own), inline("user")]);
      const outputs = launches.map(
        ({ body }) => (body as { manifest: { output?: unknown } }).manifest.output,
      );
      expect(outputs).toEqual([
        { schema: { type: "object", properties: {}, additionalProperties: true } },
        own.output,
        undefined,
      ]);
    }, 30_000);

    it("is shown under the warnings meant for the agent's author", async () => {
      const warnings = RUN_LAUNCH_WARNING_CODES.map((code) => ({ code, message: code }));
      const turn = await turnOf([ask("brand")], { runs, outcomes: { brand: { warnings } } });
      expect(shown(turn)).toEqual([true]);
      expect(turn.results[0]!.warnings).toEqual(warnings);
      expect(capture.bodies).toHaveLength(1);
    }, 30_000);

    it.each<[reason: string, call: Call, outcome?: RunOutcome]>([
      ["it is structured data", ask("brand"), { result: { total: 3 } }],
      ["it holds data beside its text", ask("brand"), { result: { message: "Oui", total: 3 } }],
      ["it is cut", ask("brand"), { result: { message: "é".repeat(20_000) } }],
      ...CONNECTION_RESOLUTION_WARNING_CODES.map((code): [string, Call, RunOutcome] => [
        `an integration is missing (${code})`,
        ask("brand"),
        { warnings: [{ code, field: "integrations.@acme/crm", message: "No connection." }] },
      ]),
    ])(
      "goes back to the model, told that the user has not read it, when %s",
      async (_reason, call, outcome = {}) => {
        const turn = await turnOf([call], { runs, outcomes: { brand: outcome } });
        expect(shown(turn)).toEqual([false]);
        expect(capture.bodies).toHaveLength(2);
        expect(capture.bodies[1]).not.toContain(NOTE);
        // In the budget's block, which no reader of the thread sees.
        expect(turn.responses[0]!.content[1]!.text).toStartWith(`${UNREAD}\n[turn budget]`);
        expect(turn.outcome).toEqual({ finishReason: "stop", answerText: ANSWER });
      },
      30_000,
    );

    it.each<[reason: string, call: Call, outcome?: RunOutcome]>([
      ["the model asked for it", ask("brand", "you")],
      ["the run failed", ask("brand"), { status: "failed", error: "Boom" }],
      ["the run was cancelled", ask("brand"), { status: "cancelled" }],
      ["the run timed out", ask("brand"), { status: "timeout" }],
      ["its text is blank", ask("brand"), { result: { message: " \n" } }],
      ["the run gave none", ask("brand"), { result: null }],
      [
        "the run is not finished",
        [
          "start_run",
          {
            kind: "agent",
            scope: "@acme",
            name: "brand",
            answer_to: "user",
            space_id: "spc_live",
            wait: 0,
          },
        ],
      ],
    ])(
      "goes back to the model, told nothing of who read it, when %s",
      async (_reason, call, outcome = {}) => {
        const turn = await turnOf([call], { runs, outcomes: { brand: outcome } });
        expect(turn.launches).toHaveLength(1);
        expect(shown(turn)).toEqual([false]);
        expect(capture.bodies).toHaveLength(2);
        expect(capture.bodies[1]).not.toContain(NOTE);
        expect(capture.bodies[1]).not.toContain(UNREAD);
        expect(turn.outcome).toEqual({ finishReason: "stop", answerText: ANSWER });
      },
      30_000,
    );

    it("ends the turn when both calls of a message are shown", async () => {
      const turn = await turnOf([{ calls: [ask("brand"), ask("legal")] }], { runs });
      expect(shown(turn)).toEqual([true, true]);
      expect(capture.bodies).toHaveLength(1);
      expect(turn.outcome.answerText.split("\n\n").sort()).toEqual([
        "Answer of run_new_1",
        "Answer of run_new_2",
      ]);
    }, 30_000);

    it.each<[string, Call, RunOutcome]>([
      ["failed", ask("legal"), { status: "failed", error: "Boom" }],
      ["is for the model", ask("legal", "you"), {}],
    ])(
      "goes on when the other call of the message %s, the model told what was read",
      async (_, other, legal) => {
        const turn = await turnOf([{ calls: [ask("brand"), other] }], {
          runs,
          outcomes: { legal },
        });
        const read = turn.results.map(({ packageId }) => packageId === "@acme/brand");
        expect(read.toSorted()).toEqual([false, true]);
        expect(shown(turn)).toEqual(read);
        expect(capture.bodies).toHaveLength(2);
        const sent = (
          JSON.parse(capture.bodies[1]!) as { messages: { role: string; content: unknown }[] }
        ).messages.filter(({ role }) => role === "tool");
        expect(sent.map(({ content }) => JSON.stringify(content).includes(NOTE))).toEqual([
          true,
          false,
        ]);
        expect(turn.outcome.answerText).toBe(ANSWER);
      },
      30_000,
    );

    it("leaves the turn's text to what the model wrote beside its call", async () => {
      const turn = await turnOf([{ text: "Je lui demande.", calls: [ask("brand")] }], { runs });
      expect(shown(turn)).toEqual([true]);
      expect(turn.outcome.answerText).toBe("Je lui demande.");
    }, 30_000);

    const searches = Array.from({ length: CHAT_TOOL_STEP_BUDGET - 1 }, (): Call => ["search", {}]);

    it("ends the turn on the last step of its budget, which is not reached", async () => {
      const turn = await turnOf([...searches, ask("brand")], { runs });
      expect(shown(turn).at(-1)).toBe(true);
      expect(capture.bodies).toHaveLength(CHAT_TOOL_STEP_BUDGET);
      expect(stepsOf(turn.entries, "reprompt")).toEqual([]);
      expect(turnEnd(turn.entries)).toMatchObject({
        finish_reason: "stop",
        tool_step_budget_reached: false,
      });
    }, 30_000);

    it("leaves the budget its closing call when another call of that step was not shown", async () => {
      const turn = await turnOf([...searches, { calls: [ask("brand"), ask("legal", "you")] }], {
        runs,
      });
      expect(capture.bodies).toHaveLength(CHAT_MAX_STEPS);
      expect(stepsOf(turn.entries, "reprompt")).toHaveLength(1);
      expect(turnEnd(turn.entries)).toMatchObject({ tool_step_budget_reached: true });
    }, 30_000);
  });
});
