// SPDX-License-Identifier: Apache-2.0

/**
 * A message whose entries the database refuses, for a moment or for good: none is stored twice, none
 * is missing without the transcript saying so, and the conversation goes on.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { runs } from "@appstrate/db/schema";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { logger } from "../../../src/lib/logger.ts";
import * as ingestion from "../../../src/services/run-event-ingestion.ts";
import { hostedRunReleased } from "../../../src/services/run-tracker.ts";
import type { CompletionAnswer } from "../../../../../e2e/helpers/completion-stream.ts";
import type { TestContext } from "../../helpers/auth.ts";
import { chatOf, seedChat, useChatScript, type ModelRequest } from "../../helpers/chat.ts";
import { db } from "../../helpers/db.ts";
import { seedLaunchedRun } from "../../helpers/message-fixtures.ts";
import { waitUntil } from "../../helpers/run-connection-fixtures.ts";
import { runTranscriptRows, warningSteps } from "../../helpers/transcript.ts";
import { clearTranscriptFault, failTranscriptInsert } from "../../helpers/transcript-fault.ts";

/** Longer than every attempt at an entry that is never stored. */
const GIVEN_UP_MS = 20_000;

const CALL = { name: "note", arguments: { content: "RETENIR" } };

/** An entry told in a word: a text's words, a call or its response, a step's code or type. */
const told = (entry: PublicTranscriptEntry) => {
  if (entry.kind === "step") return entry.data.code ?? entry.type;
  const [part] = entry.parts;
  return part?.type === "text" ? part.content : part?.type;
};

describe("a message whose entries the database refuses", () => {
  let ctx: TestContext;
  let chat: ReturnType<typeof chatOf>;
  let id: string;
  const script = useChatScript();

  beforeEach(async () => {
    ({ ctx, chat, id } = await seedChat());
  });
  afterEach(clearTranscriptFault);

  const transcript = async () => (await chat.transcript(id)).map(told);

  const invokeGetRun = (runId: string) => ({
    name: "invoke_operation",
    arguments: {
      operation_id: "getRun",
      space_id: ctx.defaultSpaceId,
      path_params: { id: runId },
    },
  });

  /** Answers each request with the next of `answers`, then goes on with the last. */
  const answering = (...answers: CompletionAnswer[]) => {
    let next = 0;
    return script(() => answers[Math.min(next++, answers.length - 1)]!);
  };

  const WHOLE = ["bonjour", "tool_call", "tool_call_response", "ENFIN", "turn_end"];

  for (const [what, marker] of [
    ["the reply", "ENFIN"],
    ["the message that makes a call", "RETENIR"],
    ["the result of a call", "tool_call_response"],
  ] as const) {
    it(`once, stores ${what} all the same, once and in order`, async () => {
      answering(CALL, "ENFIN");
      await failTranscriptInsert(marker, "40001", { once: true });
      const run = await chat.say(id, "bonjour");
      expect(run).toMatchObject({ status: "success", toolCallCount: 1 });
      expect(await transcript()).toEqual(WHOLE);
      const stored = await runTranscriptRows(run.id);
      expect(stored.every((row) => row.chatSessionId === id && row.turnId === run.id)).toBe(true);
    });
  }

  it("once, stores the result that tells a run's end, which is told once", async () => {
    answering("Salut.");
    await chat.say(id, "salut");
    const ended = await seedLaunchedRun(ctx, id, { status: "success", completedAt: new Date() });
    answering(invokeGetRun(ended.id), "ENFIN");
    const owed = async () =>
      (await db.select().from(runs).where(eq(runs.id, ended.id)))[0]!.chatEndOwed;
    await failTranscriptInsert("tool_call_response", "40001", { once: true });
    expect(await owed()).toBe(true);
    expect((await chat.say(id, "bonjour")).status).toBe("success");
    expect(await owed()).toBe(false);
    expect(await transcript()).toEqual(["salut", "Salut.", "turn_end", ...WHOLE]);
  });

  it("stores an entry once when it is its answer that was lost", async () => {
    answering(CALL, "ENFIN");
    const { ingestHostedEvent } = ingestion;
    const attempts = new Map<number, number>();
    const seam = spyOn(ingestion, "ingestHostedEvent").mockImplementation(async (...event) => {
      const sequence = event[2];
      const attempt = (attempts.get(sequence) ?? 0) + 1;
      attempts.set(sequence, attempt);
      const receipt = await ingestHostedEvent(...event);
      if (attempt === 1) throw new Error("connection lost");
      return receipt;
    });
    try {
      expect((await chat.say(id, "bonjour")).status).toBe("success");
    } finally {
      seam.mockRestore();
    }
    expect(attempts.size).toBeGreaterThan(0);
    expect([...attempts.values()].every((count) => count === 2)).toBe(true);
    expect(await transcript()).toEqual(WHOLE);
  });

  /** A call whose result alone holds the word RESULTAT. */
  const readingRun = async () => {
    const run = await seedLaunchedRun(ctx, null, {
      status: "success",
      completedAt: new Date(),
      result: { output: "RESULTAT" },
    });
    return invokeGetRun(run.id);
  };

  /** The ids of the calls a request makes, and of the calls it holds the result of. */
  const pairing = ({ messages }: ModelRequest) => ({
    called: messages.flatMap(({ tool_calls = [] }) =>
      (tool_calls as { id: string }[]).map((call) => call.id),
    ),
    answered: (messages as { tool_call_id?: string }[]).flatMap(
      ({ tool_call_id }) => tool_call_id ?? [],
    ),
  });

  for (const [what, marker, first, left] of [
    [
      "a call without its result",
      "RESULTAT",
      readingRun,
      ["bonjour", "tool_call", "events_lost", "tool_call", "tool_call_response"],
    ],
    [
      "a result without its call",
      "RETENIR",
      async () => CALL,
      ["bonjour", "events_lost", "tool_call_response", "tool_call", "tool_call_response"],
    ],
  ] as const) {
    it(
      `for good, says so where it is missing, and goes on over ${what}`,
      async () => {
        const answers = [await first(), { name: "note", arguments: { content: "SUITE" } }];
        const written = Promise.withResolvers<void>();
        const { requests } = script(async () => {
          const next = answers.shift();
          if (!next) await written.promise;
          return next ?? "ENFIN";
        });
        await failTranscriptInsert(marker, "40001");
        const runId = await chat.accepted(id, "bonjour");
        // What follows the loss is read while the message still runs.
        await waitUntil("what follows the loss", async () => {
          return (await transcript()).length === left.length;
        });
        expect(await transcript()).toEqual([...left]);
        const [running] = await db.select().from(runs).where(eq(runs.id, runId));
        expect(running!.status).toBe("running");
        written.resolve();
        expect((await chat.ended(id)).status).toBe("success");
        expect(await transcript()).toEqual([...left, "ENFIN", "turn_end"]);
        expect(await warningSteps(runId, "events_lost")).toMatchObject([
          { level: "warn", data: { count: 1 } },
        ]);

        await clearTranscriptFault();
        expect((await chat.say(id, "et ensuite ?")).status).toBe("success");
        const { called, answered } = pairing(requests.at(-1)!);
        expect(answered.length).toBeGreaterThan(0);
        expect(answered.toSorted()).toEqual(called.toSorted());
      },
      GIVEN_UP_MS,
    );
  }

  it(
    "for good, says so before the end of the message when the last entry is the one missing",
    async () => {
      answering(CALL, "ENFIN");
      await failTranscriptInsert("ENFIN", "40001");
      const run = await chat.say(id, "bonjour");
      expect(run.status).toBe("success");
      expect(await transcript()).toEqual([
        "bonjour",
        "tool_call",
        "tool_call_response",
        "events_lost",
        "turn_end",
      ]);
      expect(await warningSteps(run.id, "events_lost")).toMatchObject([{ data: { count: 1 } }]);
    },
    GIVEN_UP_MS,
  );

  it(
    "for good, its end among them, is logged without what the query held",
    async () => {
      answering("ENFIN");
      await failTranscriptInsert("turn_end", "40001");
      const errors = spyOn(logger, "error");
      try {
        const runId = await chat.accepted(id, "bonjour");
        await hostedRunReleased(runId);
        expect(errors.mock.calls).toEqual([
          ["chat message end failed", { runId, err: "injected transcript fault" }],
        ]);
      } finally {
        errors.mockRestore();
      }
    },
    GIVEN_UP_MS,
  );

  it("for good, counts each one when a stop is past its grace and the platform closes it", async () => {
    const held = Promise.withResolvers<void>();
    const calls = ["un", "deux", "trois", "quatre", "cinq"];
    script(async ({ messages }) => {
      if (messages.at(-1)!.role !== "tool") {
        return calls.map((content) => ({ name: "note", arguments: { content } }));
      }
      held.resolve();
      return new Promise<never>(() => {});
    });
    // Each response is refused for as long as its attempts last: together, for longer than a stop waits.
    await failTranscriptInsert("tool_call_response", "40001");
    const runId = await chat.accepted(id, "bonjour");
    await held.promise;
    expect((await chat.request(`/sessions/${id}/stop`, "POST")).ok).toBe(true);
    const status = async () => (await db.select().from(runs).where(eq(runs.id, runId)))[0]!.status;
    await waitUntil("its close", async () => (await status()) !== "running", GIVEN_UP_MS);
    expect(await status()).toBe("cancelled");
    expect(await transcript()).toEqual(["bonjour", "tool_call", "events_lost", "turn_end"]);
    expect(await warningSteps(runId, "events_lost")).toMatchObject([
      { data: { count: calls.length } },
    ]);
  }, 30_000);
});
