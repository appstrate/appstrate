// SPDX-License-Identifier: Apache-2.0

/**
 * The Pi chat turn's teardown, asserted by DRIVING it.
 *
 * Four things must be released when a turn ends, on every exit: the Pi event
 * subscription (the driver subscribes once; `dispose()` drops every listener of the session), the platform MCP
 * client, the deadline timer, and the concurrency slot.
 *
 * The failure that actually happened: `await typedSession.abort()` on a session
 * whose abort never settles wedged the turn, so the slot was never released and
 * six such turns exhausted `CHAT_PI_MAX_CONCURRENCY` until the process
 * restarted. Reading `loop.ts` for string literals could only ever catch a
 * rename, so the session is injected instead (`MessageLoopInput.createSession`) and
 * made to misbehave the way a real one cannot be asked to. Everything else runs
 * for real: the MCP handshake over an in-process transport, the Pi SDK,
 * `ModelRuntime`, the resource loader, the projected history.
 */

import { describe, it, expect } from "bun:test";
import { CHAT_TOOL_STEP_BUDGET } from "@appstrate/core/chat-turn-metadata";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { createPiProxyModelBinding } from "@appstrate/runner-pi/model-binding";
import {
  runMessageLoop,
  type MessageLoopInput,
} from "../../../../src/services/chat-messages/loop.ts";
import { inertTurnSpaces } from "./turn-spaces.ts";
import { stubPlatformMcp, type StubPiSession } from "./pi-turn.ts";

type OrgModel = Parameters<typeof createPiProxyModelBinding>[0]["model"];

const ORGANIZATION = inertTurnSpaces();

/** Nothing listens here — every hop must go through the injected transport. */
const ORIGIN = "http://127.0.0.1:1";

/**
 * The engine's own bound on a session wind-down (`SESSION_ABORT_GRACE_MS`),
 * plus room for the turn's real construction. A regression here does not fail
 * an assertion — it hangs — so the budget must exceed the grace by enough that
 * a timeout means "never gave up", not "was slow".
 */
const TURN_TIMEOUT_MS = 20_000;

/**
 * The bound itself, shortened: every case here that holds a wind-down which
 * never settles would otherwise wait out the engine's production grace. What
 * is under test is that the turn gives up at all, not how long it waits.
 */
const WIND_DOWN_GRACE_MS = 100;

/**
 * One in-process transport playing the platform MCP endpoint.
 *
 * The SDK's Streamable-HTTP transport hands every POST the signal of its own
 * `AbortController` and aborts it in `close()` — the one externally visible
 * trace of the client being closed: a 2026-07-28 client opens no standalone stream.
 */
function mcpTransport() {
  const signals: AbortSignal[] = [];
  const platform = stubPlatformMcp([]);
  return {
    url: platform.url,
    fetch: ((input, init) => {
      if (init?.signal) signals.push(init.signal);
      return platform.fetch(input, init);
    }) as typeof fetch,
    /** The client's transport was opened AND closed. */
    closed: () => signals.length > 0 && signals.every((s) => s.aborted),
  };
}

function orgModel(): OrgModel {
  return {
    id: "preset_teardown",
    modelId: "upstream-model-never-called",
    apiShape: "openai-completions",
    pi_provider: "openai",
    pi_dialect: null,
    input: ["text"],
    contextWindow: 128_000,
    maxTokens: 4_096,
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  };
}

interface StubSession {
  /** The session handed to the engine. */
  session: StubPiSession;
  /** Resolves once the engine has asked for the session (construction done). */
  built: Promise<void>;
  /** How many times the engine disposed the session, which drops its event listeners. */
  disposeCount: () => number;
  /** Whether the engine ever subscribed at all. */
  subscribed: () => boolean;
  /** Whether the engine asked the session to wind down. */
  aborted: () => boolean;
}

/**
 * A Pi session that never finishes anything.
 *
 * `prompt()` hangs (the engine's own abort race is what ends it) and `abort()`
 * settles only if `abortSettles` says so — the misbehaviour a real
 * `AgentSession` cannot be asked for, and the one the turn must survive.
 */
function stubSession(abortSettles: boolean): StubSession {
  let disposals = 0;
  let didSubscribe = false;
  let didAbort = false;
  let markBuilt!: () => void;
  const built = new Promise<void>((resolve) => {
    markBuilt = resolve;
  });

  const session = {
    agent: {},
    setActiveToolsByName: () => {},
    prompt: () => new Promise<void>(() => {}),
    subscribe: () => {
      didSubscribe = true;
      // Reported on the NEXT tick so "the engine has a live session" is true
      // when the test presses stop, and the stop cannot land during setup.
      markBuilt();
      return () => {};
    },
    dispose: () => {
      disposals += 1;
    },
    abort: () => {
      didAbort = true;
      return abortSettles ? Promise.resolve() : new Promise<void>(() => {});
    },
  } as unknown as StubPiSession;

  return {
    session,
    built,
    disposeCount: () => disposals,
    subscribed: () => didSubscribe,
    aborted: () => didAbort,
  };
}

/** Drive one turn against the stub session and collect what teardown released. */
async function runStubbedTurn(abortSettles: boolean) {
  const transport = mcpTransport();
  const stub = stubSession(abortSettles);
  const binding = createPiProxyModelBinding({
    model: orgModel(),
    origin: ORIGIN,
    dispatch: fetch,
  })!;

  let released = 0;
  const entries: TranscriptEntryBody[] = [];
  const stop = new AbortController();

  const createSession: NonNullable<MessageLoopInput["createSession"]> = async () => {
    return { session: stub.session };
  };

  const turn = runMessageLoop({
    slot: {
      release() {
        released += 1;
      },
    },
    modelBinding: binding,
    presetId: "preset_teardown",
    modelLabel: "Teardown preset",
    orgId: "org_teardown",
    userId: "user_teardown",
    chatSessionId: "chs_teardown",
    runId: "run_teardown",
    modelName: "teardown-model",
    history: [],
    prompt: {
      id: "1",
      turn_id: "trn_1",
      kind: "message",
      role: "user",
      parts: [{ type: "text", content: "dis bonjour" }],
    },
    sink: {
      append: async (entry) => {
        entries.push(entry);
        return entries.length + 1;
      },
      end: async (ending) => {
        entries.push(ending.step);
      },
    },
    system: "You are a helpful assistant.",
    shownSkills: new Set(),
    readsSkills: true,
    generation: {},
    platformMcp: {
      url: transport.url,
      headers: {},
      organization: ORGANIZATION,
      fetch: transport.fetch,
    },
    abortSignal: stop.signal,
    createSession,
    windDownGraceMs: WIND_DOWN_GRACE_MS,
  });

  // Press stop only once the session exists and its prompt is in flight —
  // otherwise the abort lands during construction and never reaches the branch
  // under test.
  await stub.built;
  stop.abort(new Error("stopped by user"));

  const outcome = await turn;
  return { outcome, entries, released: () => released, stub, mcpClosed: transport.closed };
}

describe("message loop teardown", () => {
  it(
    "tears the turn down even when the session abort never settles",
    async () => {
      // The regression: with an unbounded `await typedSession.abort()`, this
      // `runMessageLoop` never resolves and the test times out instead of failing —
      // the producer is wedged, so nothing below it runs.
      const { released, stub, mcpClosed } = await runStubbedTurn(false);

      expect(stub.aborted()).toBe(true);
      // (1) The subscription was taken AND released (session disposed), exactly once.
      expect(stub.subscribed()).toBe(true);
      expect(stub.disposeCount()).toBe(1);
      // (2) The MCP client was closed, down to its transport.
      expect(mcpClosed()).toBe(true);
      // (3) The concurrency slot was released when the turn ended. Without it,
      // `CHAT_PI_MAX_CONCURRENCY` turns like this one 429 every later chat.
      expect(released()).toBe(1);
    },
    TURN_TIMEOUT_MS,
  );

  it(
    "releases the same four things on a wind-down that does settle",
    async () => {
      // Control: identical turn, cooperative session. Passes before and after —
      // a failure here means the bound displaced the normal path rather than
      // adding a floor under it.
      const { released, stub, mcpClosed } = await runStubbedTurn(true);

      expect(stub.aborted()).toBe(true);
      expect(stub.disposeCount()).toBe(1);
      expect(mcpClosed()).toBe(true);
      expect(released()).toBe(1);
    },
    TURN_TIMEOUT_MS,
  );

  it(
    "closes a stopped turn with a well-formed, non-error ending",
    async () => {
      // Teardown must not be bought by mangling what the reader sees: a stop is
      // a normal ending, so the turn closes with a `cancelled` step and no error.
      const { outcome, entries } = await runStubbedTurn(false);

      expect(outcome.finishReason).toBe("cancelled");
      const last = entries.at(-1);
      expect(last).toMatchObject({
        kind: "step",
        type: "turn_end",
        data: { finish_reason: "cancelled" },
      });
      expect(entries.some((entry) => entry.kind === "step" && entry.type === "error")).toBe(false);
    },
    TURN_TIMEOUT_MS,
  );

  it(
    "stores every entry handed before the turn ends, when its closing throws",
    async () => {
      // The step cap fires, the reprompt step is handed to a slow store, the final step fails and
      // the session's teardown throws: the turn's end frees the conversation, so the entry must be
      // stored by then or the next turn reads a history without it.
      const transport = mcpTransport();
      const order: string[] = [];
      const store = async (entry: TranscriptEntryBody): Promise<number> => {
        const name = entry.kind === "step" ? entry.type : entry.role;
        await Bun.sleep(50);
        order.push(`stored:${name}`);
        return order.length + 1;
      };
      const listeners: Array<(event: unknown) => void> = [];
      let prompts = 0;
      const session = {
        agent: {} as StubPiSession["agent"],
        setActiveToolsByName: () => {},
        prompt: async () => {
          prompts += 1;
          if (prompts > 1) throw new Error("final step failed");
          // The budget's model calls, the last one asking for a tool again: the cap fires.
          for (let call = 0; call < CHAT_TOOL_STEP_BUDGET; call += 1) {
            const event = { type: "message_start", message: { role: "assistant" } };
            for (const listen of listeners) listen(event);
          }
          await session.agent.finishTurn?.({ toolResults: [{ toolCallId: "call_1" }] });
        },
        subscribe: (fn: (event: unknown) => void) => {
          listeners.push(fn);
          return () => {};
        },
        dispose: () => {
          throw new Error("dispose failed");
        },
        abort: () => Promise.resolve(),
      } satisfies StubPiSession;

      const turn = runMessageLoop({
        slot: { release() {} },
        modelBinding: createPiProxyModelBinding({
          model: orgModel(),
          origin: ORIGIN,
          dispatch: fetch,
        })!,
        presetId: "preset_teardown",
        modelLabel: "Teardown preset",
        orgId: "org_teardown",
        userId: "user_teardown",
        chatSessionId: "chs_teardown",
        runId: "run_teardown",
        modelName: "teardown-model",
        history: [],
        prompt: {
          id: "1",
          turn_id: "trn_1",
          kind: "message",
          role: "user",
          parts: [{ type: "text", content: "dis bonjour" }],
        },
        sink: {
          append: async (entry) => store(entry),
          end: async (ending) => {
            await store(ending.step);
          },
          live: {
            delta: () => {},
            endMessage: () => "live_1",
            settled: () => {},
            close: async () => {
              order.push("close");
            },
          },
        },
        system: "You are a helpful assistant.",
        shownSkills: new Set(),
        readsSkills: true,
        generation: {},
        platformMcp: {
          url: transport.url,
          headers: {},
          organization: ORGANIZATION,
          fetch: transport.fetch,
        },
        abortSignal: new AbortController().signal,
        createSession: async () => ({ session }),
        windDownGraceMs: WIND_DOWN_GRACE_MS,
      });

      // The turn still closes on its failure, after what it handed over.
      expect((await turn).finishReason).toBe("error");
      expect(order).toEqual(["stored:reprompt", "stored:error", "stored:turn_end", "close"]);
    },
    TURN_TIMEOUT_MS,
  );
});
