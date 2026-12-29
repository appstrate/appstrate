// SPDX-License-Identifier: Apache-2.0

/**
 * Test helpers for PiRunner unit tests. Centralises the small
 * primitives (mock session, capture sink, test subclass) so every
 * test file reads the same way.
 */

import { spyOn } from "bun:test";
import type { InternalSink, PromptableSession, ToolWideningSession } from "../src/pi-runner.ts";
import type { DrivableSession, TranscriptDriver } from "../src/transcript/driver.ts";
import type { MeteredRequest, ModelRequestMeter, PiUsage } from "../src/transcript/usage.ts";
import { readTranscriptEntryEvent, TRANSCRIPT_ENTRY_EVENT } from "@appstrate/afps-runtime/events";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiRunner, type PiModelConfig, type PiRunnerOptions } from "../src/pi-runner.ts";
import { buildPiModel } from "../src/pi-model.ts";
import { unsafeSchema, type ExtensionFactory } from "../src/pi-sdk.ts";
import { LLM_PROXY_ROUTES } from "../src/llm-proxy-routes.ts";
import type { EventReceipt, EventSink } from "@appstrate/afps-runtime/interfaces";
import type { RunEvent, ExecutionContext } from "@appstrate/afps-runtime/types";
import type { TerminalRunResult } from "@appstrate/afps-runtime/runner";
import {
  BUNDLE_FORMAT_VERSION,
  bundleIntegrity,
  computeRecordEntries,
  recordIntegrity,
  serializeRecord,
  type Bundle,
  type BundlePackage,
  type PackageIdentity,
} from "@appstrate/afps-runtime/bundle";

/** Fake Pi SDK session with driver methods the tests can invoke directly. */
export interface FakeSession extends DrivableSession, PromptableSession, ToolWideningSession {
  /** Drive a raw Pi SDK event onto the driver. */
  emit(event: unknown): void;
  /** Settle one assistant message, as Pi does: `message_end` carrying it. */
  endMessage(message: Record<string, unknown>): void;
  /** Every message passed to `prompt()`, in order. */
  prompts: string[];
  /** Times the driver's `onLoopSettled` fired (stands in for `session.abort()`). */
  aborts: number;
  /** Test hook: drives what the session does during a `prompt()` turn. */
  onPrompt?: (message: string) => void | Promise<void>;
  /** Every `setActiveToolsByName()` argument, in order (raw, pre-resolution). */
  setActiveToolsCalls: string[][];
  /**
   * Ordered trace of the two calls that must happen in sequence — a
   * `"set_active_tools"` entry followed by `"prompt"` proves the tool set was
   * narrowed BEFORE the corrective turn went out.
   */
  callLog: Array<"set_active_tools" | "prompt">;
  /** Tools the agent may call on the next turn, after registry resolution. */
  activeTools: string[];
  /** Active tool names snapshotted at each `prompt()` call, in order. */
  activeToolsAtPrompt: string[][];
}

/**
 * @param opts.toolRegistry names the SDK tool registry resolves. Mirrors
 *   production: the four Pi built-ins plus the `output` harness tool that
 *   {@link PiRunner} registers when the agent declares an `output.schema`. Drop
 *   `"output"` (or `"read"`) from it to reproduce the defended cases where a
 *   name the corrective turn asks for is one the SDK never resolved.
 * @param opts.activeTools names active BEFORE the test acts, defaulting to the
 *   whole registry. Production is narrower — `createAgentSession` activates
 *   four of the seven Pi built-ins — so pass this to reproduce a registry that
 *   knows more tools than the session has switched on.
 */
export function createFakeSession(
  opts: { toolRegistry?: string[]; activeTools?: string[] } = {},
): FakeSession {
  const listeners: Array<(event: unknown) => void> = [];
  const toolRegistry = new Set(opts.toolRegistry ?? ["read", "bash", "edit", "write", "output"]);
  const session: FakeSession = {
    subscribe(cb) {
      listeners.push(cb);
    },
    prompts: [],
    aborts: 0,
    setActiveToolsCalls: [],
    callLog: [],
    activeTools: opts.activeTools ?? [...toolRegistry],
    activeToolsAtPrompt: [],
    getActiveToolNames() {
      return [...session.activeTools];
    },
    getAllTools() {
      return [...toolRegistry].map((name) => ({ name }));
    },
    setActiveToolsByName(toolNames: string[]) {
      session.setActiveToolsCalls.push([...toolNames]);
      session.callLog.push("set_active_tools");
      // Silent-drop semantics, per the SDK contract documented on
      // `PromptableSession.setActiveToolsByName`. A fake that accepted every
      // name would make the narrowing tests vacuous.
      session.activeTools = toolNames.filter((name) => toolRegistry.has(name));
    },
    async prompt(message: string) {
      session.prompts.push(message);
      session.callLog.push("prompt");
      session.activeToolsAtPrompt.push([...session.activeTools]);
      await session.onPrompt?.(message);
    },
    emit(event) {
      for (const cb of listeners) cb(event);
    },
    endMessage(message) {
      session.emit({
        type: "message_end",
        message: { role: "assistant", content: [], ...message },
      });
    },
  };
  return session;
}

/**
 * Capture-all {@link EventSink}. Records every handled event and the
 * finalize argument for assertion. A transcript entry is answered with its id,
 * its position in the transcript from 1, as the platform's store answers it.
 */
interface CaptureSink extends EventSink {
  events: RunEvent[];
  finalized: TerminalRunResult | null;
  finalizeCalls: number;
  finalize: (result: TerminalRunResult) => Promise<void>;
}

/** `receipt` answers an entry in place of its id at once: a store that is slow, stalls or fails. */
export function createCaptureSink(
  receipt: (entryId: string) => Promise<EventReceipt> = async (entryId) => ({ entryId }),
): CaptureSink {
  const events: RunEvent[] = [];
  const sink: CaptureSink = {
    events,
    finalized: null,
    finalizeCalls: 0,
    handle: async (event: RunEvent) => {
      events.push(event);
      if (event.type === TRANSCRIPT_ENTRY_EVENT) return receipt(String(entriesOf(events).length));
    },
    finalize: async (result: TerminalRunResult) => {
      sink.finalized = result;
      sink.finalizeCalls += 1;
    },
  };
  return sink;
}

/** Capture of an {@link InternalSink}: its events, and the output recorded through it. */
export function createInternalCapture(): InternalSink & {
  events: RunEvent[];
  outputs: unknown[];
} {
  const events: RunEvent[] = [];
  const outputs: unknown[] = [];
  return {
    events,
    outputs,
    async emit(event) {
      events.push(event);
    },
    recordOutput(data) {
      outputs.push(data);
    },
  };
}

/** The transcript entries among `events`, in order; throws on one the stored schema refuses. */
export function entriesOf(events: readonly RunEvent[]): TranscriptEntryBody[] {
  return events.flatMap((event) => {
    const read = readTranscriptEntryEvent(event);
    if (read === null) return [];
    if (!read.ok) throw new Error(`invalid transcript entry: ${read.error}`);
    return [read.entry];
  });
}

/** The steps of `type` among `events`. */
export function stepsOf(
  events: readonly RunEvent[],
  type: string,
): Array<Extract<TranscriptEntryBody, { kind: "step" }>> {
  return entriesOf(events).filter(
    (entry): entry is Extract<TranscriptEntryBody, { kind: "step" }> =>
      entry.kind === "step" && entry.type === type,
  );
}

export function makeContext(overrides: Partial<ExecutionContext> = {}): ExecutionContext {
  return {
    runId: "run_test",
    input: {},
    memories: [],
    ...overrides,
  };
}

// ─── Bundle construction ─────────────────────────────────────────────

const TEST_ENC = new TextEncoder();

/**
 * Build a {@link BundlePackage} from a scoped name + version + file map.
 * `type` is baked into the package manifest so {@link prepareBundleForPi}'s
 * type-based partition (skill) picks up each dep correctly.
 */
export function makeBundlePackage(
  name: `@${string}/${string}`,
  version: string,
  type: "agent" | "skill",
  files: Record<string, string | Uint8Array> = {},
  extraManifest: Record<string, unknown> = {},
): BundlePackage {
  const identity = `${name}@${version}` as PackageIdentity;
  const manifest = { name, version, type, ...extraManifest };
  const filesMap = new Map<string, Uint8Array>();
  filesMap.set("manifest.json", TEST_ENC.encode(JSON.stringify(manifest)));
  for (const [k, v] of Object.entries(files)) {
    filesMap.set(k, typeof v === "string" ? TEST_ENC.encode(v) : v);
  }
  const integrity = recordIntegrity(serializeRecord(computeRecordEntries(filesMap)));
  return { identity, manifest, files: filesMap, integrity };
}

/** Build a {@link Bundle} from a root package + an arbitrary list of deps. */
export function makeTestBundle(root: BundlePackage, deps: BundlePackage[] = []): Bundle {
  const packages = new Map<PackageIdentity, BundlePackage>();
  packages.set(root.identity, root);
  for (const d of deps) packages.set(d.identity, d);
  const pkgIndex = new Map<PackageIdentity, { path: string; integrity: string }>();
  for (const p of packages.values()) {
    pkgIndex.set(p.identity, {
      path: `packages/${(p.manifest as { name: string }).name}/${(p.manifest as { version: string }).version}/`,
      integrity: p.integrity,
    });
  }
  return {
    bundleFormatVersion: BUNDLE_FORMAT_VERSION,
    root: root.identity,
    packages,
    integrity: bundleIntegrity(pkgIndex),
  };
}

/**
 * Subclass of {@link PiRunner} that replaces the session-creation
 * `executeSession` with a scripted generator. Tests pass a function
 * that runs events against a {@link FakeSession} driven by the real
 * transcript driver, avoiding the Pi SDK entirely.
 *
 * The override mirrors the production tail of `executeSession`: the driver is
 * created with the `output` requirement the runner's `outputSchema` implies
 * + early-stop callback, and the real `maybeRepromptForOutput` runs once the
 * script's "agent loop" settles. A script that never emits a successful
 * `output` therefore exercises the missing-`output` re-prompt end to end
 * through `run()`.
 */
type SessionScript = (
  session: FakeSession,
  ctx: ExecutionContext,
  signal: AbortSignal | undefined,
) => Promise<void>;

export class ScriptedPiRunner extends PiRunner {
  /** @param requests the session's model request meter, as `executeSession` hands it the driver. */
  constructor(
    private readonly script: SessionScript,
    opts: Partial<ConstructorParameters<typeof PiRunner>[0]> = {},
    private readonly requests?: ModelRequestMeter,
  ) {
    super({
      model: {
        id: "test-model",
        name: "test-model",
        api: "anthropic-messages",
        provider: "anthropic",
        baseUrl: "http://localhost",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1000,
        maxTokens: 100,
      },
      systemPrompt: "you are a test",
      task: "do the test",
      toolBudget: null,
      ...opts,
    });
  }

  protected override async executeSession(
    context: ExecutionContext,
    internalSink: InternalSink,
    signal: AbortSignal | undefined,
    onDriverReady?: (driver: TranscriptDriver) => void,
  ): Promise<void> {
    const session = createFakeSession();
    const { driveRunTranscript, maybeRepromptForOutput } = await import("../src/pi-runner.ts");
    const outputRequired = this.opts.outputSchema !== undefined;
    const driver = driveRunTranscript(session, internalSink, context.runId, {
      ...(this.requests ? { requests: this.requests } : {}),
      outputRequired,
      onLoopSettled: () => {
        session.aborts += 1;
      },
      ...(signal ? { stopSignal: signal } : {}),
    });
    onDriverReady?.(driver);
    await this.script(session, context, signal);
    await maybeRepromptForOutput({ session, driver, outputRequired, signal });
  }
}

/**
 * A {@link ModelRequestMeter} whose requests the test starts and settles: `start(usage)` returns
 * the request's `settle`, which reports `usage` as the real meter does when its stream ends. A
 * request never settled stays in flight.
 */
export function createManualMeter(): ModelRequestMeter & {
  start(usage: PiUsage): () => void;
} {
  const listeners: Array<(request: MeteredRequest) => void> = [];
  const inFlight = new Set<Promise<void>>();
  return {
    install() {},
    subscribe(listener) {
      listeners.push(listener);
    },
    startedAt: () => undefined,
    async settled() {
      await Promise.allSettled([...inFlight]);
    },
    start(usage) {
      let settle!: () => void;
      const done = new Promise<void>((resolve) => {
        settle = () => {
          for (const listener of listeners) listener({ usage });
          resolve();
        };
      });
      inFlight.add(done);
      void done.finally(() => inFlight.delete(done));
      return settle;
    },
  };
}

// ─── Real run against a stub provider ────────────────────────────────

/** One request a run sent to the stub provider. */
export interface StubRequest {
  method: string;
  path: string;
  headers: Headers;
  body: string;
}

/** A gateway model of `apiShape` served by the stub at `origin`. */
export function stubGatewayModel(
  apiShape: keyof typeof LLM_PROXY_ROUTES,
): (origin: string) => PiModelConfig {
  return (origin) =>
    buildPiModel({
      id: "gateway-model",
      dialect: null,
      apiShape,
      piProvider: null,
      baseUrl: `${origin}${LLM_PROXY_ROUTES[apiShape].baseSuffix}`,
    });
}

/**
 * Drive a real {@link PiRunner} session against a local stub standing in for
 * the model provider, and return every request it received. The stub answers
 * `respond(request)`, by default a non-retryable 400 that ends the run after
 * its first request. `cwd` and `agentDir` default to a scratch directory;
 * `context` overrides the run's {@link makeContext}, `sink` the capture it reports to.
 */
export async function runAgainstStub(opts: {
  model: (origin: string) => PiModelConfig;
  respond?: (request: StubRequest) => Response | Promise<Response>;
  runner?: Partial<Omit<PiRunnerOptions, "model">>;
  context?: Partial<ExecutionContext>;
  sink?: CaptureSink;
  signal?: AbortSignal;
}): Promise<{ requests: StubRequest[]; sink: CaptureSink }> {
  const scratch = await mkdtemp(join(tmpdir(), "runner-pi-stub-"));
  const requests: StubRequest[] = [];
  const respond = opts.respond ?? (() => new Response("stop", { status: 400 }));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const captured: StubRequest = {
        method: request.method,
        path: new URL(request.url).pathname,
        headers: request.headers,
        body: await request.text(),
      };
      requests.push(captured);
      return respond(captured);
    },
  });
  const sink = opts.sink ?? createCaptureSink();
  try {
    const runner = new PiRunner({
      apiKey: "stub-key",
      systemPrompt: "Answer briefly.",
      task: "Say done.",
      cwd: scratch,
      agentDir: join(scratch, "agent"),
      authStoragePath: join(scratch, "auth.json"),
      toolBudget: null,
      ...opts.runner,
      model: opts.model(server.url.origin),
    });
    await runner.run({
      bundle: makeTestBundle(makeBundlePackage("@test/stub-run", "0.0.0", "agent", {})),
      context: makeContext(opts.context),
      eventSink: sink,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    return { requests, sink };
  } finally {
    await server.stop(true);
    await rm(scratch, { recursive: true, force: true });
  }
}

/** One streamed `openai-completions` answer making `calls` in a single message, `call_1` first. */
export function toolCallTurn(...calls: Array<{ name: string; args: unknown }>): Response {
  const chunk = (delta: unknown, finish: string | null) =>
    `data: ${JSON.stringify({
      id: "c1",
      object: "chat.completion.chunk",
      created: 0,
      model: "gateway-model",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  const toolCalls = calls.map(({ name, args }, index) => ({
    index,
    id: `call_${index + 1}`,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  }));
  return new Response(
    chunk({ role: "assistant", tool_calls: toolCalls }, null) +
      chunk({}, "tool_calls") +
      "data: [DONE]\n\n",
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

/** Names of the tools the first model request offered. */
export async function offeredTools(
  runner: Partial<Omit<PiRunnerOptions, "model">> = {},
): Promise<string[]> {
  const { requests } = await runAgainstStub({
    model: stubGatewayModel("openai-completions"),
    runner: { modelRetry: false, ...runner },
  });
  const body = JSON.parse(requests[0]!.body) as { tools?: Array<{ function?: { name?: string } }> };
  return (body.tools ?? []).map((t) => t.function?.name ?? "");
}

/** The timers armed while held, a test firing the long ones by their delay instead of waiting. */
export function holdTimers() {
  const { setTimeout: arm, clearTimeout: disarm } = globalThis;
  const armed = new Map<unknown, { ms: number; run: () => void }>();
  const set = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    ms = 0,
    ...args: unknown[]
  ) => {
    const run = () => {
      armed.delete(timer);
      callback(...args);
    };
    const timer = arm(run, ms);
    armed.set(timer, { ms, run });
    return timer;
  }) as typeof setTimeout);
  const clear = spyOn(globalThis, "clearTimeout").mockImplementation((timer?: unknown) => {
    armed.delete(timer);
    disarm(timer as ReturnType<typeof setTimeout>);
  });
  const between = (from: number, to: number) =>
    [...armed].filter(([, { ms }]) => ms >= from && ms <= to);
  return {
    /** Whether a timer of `from` to `to` ms is armed. */
    armed: (from: number, to = from): boolean => between(from, to).length > 0,
    /** Fires the armed timers of `from` to `to` ms. Throws when there is none. */
    fire(from: number, to = from): void {
      const due = between(from, to);
      if (due.length === 0) throw new Error(`no timer of ${from} to ${to} ms is armed`);
      for (const [timer, { run }] of due) {
        disarm(timer as ReturnType<typeof setTimeout>);
        run();
      }
    },
    restore(): void {
      set.mockRestore();
      clear.mockRestore();
    },
  };
}

/** The text of a tool result's block; throws on any other kind of block. */
export function blockText(
  block: { type: "text"; text: string } | { type: "image"; data: string } | undefined,
): string {
  if (block?.type !== "text") throw new Error(`expected a text block, got ${block?.type}`);
  return block.text;
}

/** A PNG of one pixel, in base64. */
export const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/** `size` characters by its argument: what makes a tool result long. */
export const echo: ExtensionFactory = (pi) => {
  pi.registerTool({
    name: "echo",
    label: "echo",
    description: "Echoes.",
    parameters: unsafeSchema<{ size: number }>({
      type: "object",
      properties: { size: { type: "number" } },
    }),
    execute: async (_id, { size }) => ({
      content: [{ type: "text", text: "e".repeat(size) }],
      details: undefined,
    }),
  });
};
