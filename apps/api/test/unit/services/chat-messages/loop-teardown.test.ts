// SPDX-License-Identifier: Apache-2.0

/**
 * The Pi chat turn's teardown, asserted by DRIVING it.
 *
 * Three things must be released when a turn ends, on every exit: the Pi event
 * subscription (the driver subscribes once; `dispose()` drops every listener of the
 * session), the platform MCP client, and the deadline timer. And the turn must END:
 * its caller frees the concurrency slot then (`answerMessage`), so six turns wedged on
 * a `session.abort()` that never settles would exhaust `CHAT_PI_MAX_CONCURRENCY` until
 * the process restarts. Reading `loop.ts` for string literals could only ever catch a
 * rename, so the session is injected instead (`MessageLoopInput.createSession`) and
 * made to misbehave the way a real one cannot be asked to. Everything else runs
 * for real: the MCP handshake over an in-process transport, the Pi SDK,
 * `ModelRuntime`, the resource loader, the projected history.
 */

import { describe, it, expect, spyOn } from "bun:test";
import { DrizzleQueryError } from "drizzle-orm";
import { CHAT_TOOL_STEP_BUDGET } from "@appstrate/core/chat-turn-metadata";
import type { EventReceipt } from "@appstrate/afps-runtime/interfaces";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { createPiProxyModelBinding } from "@appstrate/runner-pi/model-binding";
import { logger } from "../../../../src/lib/logger.ts";
import { runMessageLoop } from "../../../../src/services/chat-messages/loop.ts";
import {
  messageLoopInput,
  NOT_STREAMED,
  orgModel,
  stubPlatformMcp,
  type StubPiSession,
} from "./pi-turn.ts";

/** Nothing listens here — every hop must go through the injected transport. */
const BINDING = createPiProxyModelBinding({
  model: orgModel(),
  origin: "http://127.0.0.1:1",
  dispatch: fetch,
})!;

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
  const entries: TranscriptEntryBody[] = [];
  const stop = new AbortController();

  const turn = runMessageLoop(
    await messageLoopInput({
      modelBinding: BINDING,
      sink: {
        append: async (entry) => {
          entries.push(entry);
          return { entryId: String(entries.length + 1) };
        },
        end: async (ending) => {
          entries.push(ending.step);
        },
        live: NOT_STREAMED,
      },
      tools: transport,
      abortSignal: stop.signal,
      createSession: async () => ({ session: stub.session }),
      windDownGraceMs: WIND_DOWN_GRACE_MS,
    }),
  );

  // Press stop only once the session exists and its prompt is in flight —
  // otherwise the abort lands during construction and never reaches the branch
  // under test.
  await stub.built;
  stop.abort(new Error("stopped by user"));

  const outcome = await turn;
  return { outcome, entries, stub, mcpClosed: transport.closed };
}

describe("message loop teardown", () => {
  it(
    "tears the turn down even when the session abort never settles",
    async () => {
      // The regression: with an unbounded `await session.abort()`, this
      // `runMessageLoop` never resolves and the test times out instead of failing —
      // the producer is wedged, so nothing below it runs.
      const { stub, mcpClosed } = await runStubbedTurn(false);

      expect(stub.aborted()).toBe(true);
      // (1) The subscription was taken AND released (session disposed), exactly once.
      expect(stub.subscribed()).toBe(true);
      expect(stub.disposeCount()).toBe(1);
      // (2) The MCP client was closed, down to its transport.
      expect(mcpClosed()).toBe(true);
    },
    TURN_TIMEOUT_MS,
  );

  it(
    "releases the same things on a wind-down that does settle",
    async () => {
      // Control: identical turn, cooperative session. Passes before and after —
      // a failure here means the bound displaced the normal path rather than
      // adding a floor under it.
      const { stub, mcpClosed } = await runStubbedTurn(true);

      expect(stub.aborted()).toBe(true);
      expect(stub.disposeCount()).toBe(1);
      expect(mcpClosed()).toBe(true);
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

  for (const [ends, deadlineMs] of [
    ["cancelled", undefined],
    ["deadline", 1_000],
  ] as const) {
    it(
      `ends as ${ends} while its session is still being built`,
      async () => {
        const steps: TranscriptEntryBody[] = [];
        const stop = new AbortController();
        const outcome = await runMessageLoop(
          await messageLoopInput({
            modelBinding: BINDING,
            sink: {
              append: async () => ({ entryId: "2" }),
              end: async (ending) => void steps.push(ending.step),
              live: NOT_STREAMED,
            },
            tools: mcpTransport(),
            abortSignal: stop.signal,
            createSession: () => {
              if (ends === "cancelled") stop.abort(new Error("stopped by user"));
              return new Promise(() => {});
            },
            windDownGraceMs: WIND_DOWN_GRACE_MS,
            ...(deadlineMs ? { deadlineMs } : {}),
          }),
        );
        expect(outcome.finishReason).toBe(ends);
        expect(steps).toMatchObject([{ type: "turn_end", data: { finish_reason: ends } }]);
      },
      TURN_TIMEOUT_MS,
    );
  }

  it(
    "says why a query failed, never what it held, and is not classified by it",
    async () => {
      const steps: TranscriptEntryBody[] = [];
      const errors = spyOn(logger, "error");
      try {
        const outcome = await runMessageLoop(
          await messageLoopInput({
            modelBinding: BINDING,
            sink: {
              append: async (entry) => {
                steps.push(entry);
                return { entryId: "2" };
              },
              end: async (ending) => void steps.push(ending.step),
              live: NOT_STREAMED,
            },
            tools: mcpTransport(),
            abortSignal: new AbortController().signal,
            createSession: () =>
              Promise.reject(
                new DrizzleQueryError(
                  "select 1",
                  ["429 rate limit exceeded"],
                  new Error("connection reset"),
                ),
              ),
            windDownGraceMs: WIND_DOWN_GRACE_MS,
          }),
        );
        expect(outcome.finishReason).toBe("error");
        const told = JSON.stringify([steps, errors.mock.calls]);
        expect(told).toContain("connection reset");
        expect(told).not.toMatch(/429|rate.?limit/);
      } finally {
        errors.mockRestore();
      }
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
      const store = async (entry: TranscriptEntryBody): Promise<EventReceipt> => {
        const name = entry.kind === "step" ? entry.type : entry.role;
        await Bun.sleep(50);
        order.push(`stored:${name}`);
        return { entryId: String(order.length + 1) };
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

      const turn = runMessageLoop(
        await messageLoopInput({
          modelBinding: BINDING,
          sink: {
            append: async (entry) => store(entry),
            end: async (ending) => {
              await store(ending.step);
            },
            live: NOT_STREAMED,
          },
          tools: transport,
          createSession: async () => ({ session }),
          windDownGraceMs: WIND_DOWN_GRACE_MS,
        }),
      );

      // The turn still closes on its failure, after what it handed over.
      expect((await turn).finishReason).toBe("error");
      expect(order).toEqual(["stored:reprompt", "stored:error", "stored:turn_end"]);
    },
    TURN_TIMEOUT_MS,
  );
});
