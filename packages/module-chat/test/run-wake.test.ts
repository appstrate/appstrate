// SPDX-License-Identifier: Apache-2.0

/**
 * The turn an ended run wakes in the conversation that launched it (`run-wake.ts`), over the real
 * route and a real database with a scripted engine: who starts it, when, how many, what it reads,
 * and what is left when a gate refuses it. Which gates a woken turn passes as its user (membership,
 * rights) is `run-wake-gates.test.ts`, on the whole platform.
 */

import { afterEach, describe, it, expect } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { chatSessions, runs } from "@appstrate/db/schema";
import { notFound } from "@appstrate/core/api-errors";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import { launchStartRun } from "@appstrate/core/start-run-client";
import { RUNS_ENDED_REASON, type TranscriptEntry } from "@appstrate/core/transcript";
import { seedRun } from "../../../apps/api/test/helpers/seed.ts";
import {
  MAX_WOKEN_TURNS,
  openWokenTurn,
  startWakes,
  stopWakes,
  sweepOwedConversations,
  wakeConversation,
} from "../src/run-wake.ts";
import type { ChatEngine } from "../src/chat-stream.ts";
import { _resetChatEnvForTests } from "../src/env.ts";
import { drainTurns } from "../src/inflight.ts";
import { acquirePiChatSlot, type PiChatSlot } from "../src/pi-chat/concurrency.ts";
import { TURN_WAIT_MS } from "../src/run-reconcile.ts";
import { parseTurnEnd } from "../src/ui/turn-end.ts";
import { abortTurn } from "../../../apps/api/src/services/run-tracker.ts";
import { STALE_MARKER_MIN_AGE_MS } from "../src/turn-claim.ts";
import { withWakeBearer } from "../src/wake-auth.ts";
import {
  MODEL_PRESET_ID,
  modelsResponse,
  scriptedEngine,
  useChatHarness,
  userText,
  type PostChatOverrides,
} from "./chat-stream-harness.ts";
import { transcriptService } from "./transcript-service.ts";

const SESSION = `chs_${"a".repeat(32)}`;
const h = useChatHarness();

/** The conversation, with one answered turn of its user. */
const seed = () => h.seedTurn(SESSION, [h.ctx.defaultSpaceId], [userText("lance l'agent")]);

const launched = (overrides: Partial<typeof runs.$inferInsert> = {}) =>
  seedRun({
    packageId: null,
    orgId: h.ctx.orgId,
    spaceId: h.ctx.defaultSpaceId,
    userId: h.ctx.user.id,
    status: "running",
    originChatSessionId: SESSION,
    chatEndOwed: true,
    ...overrides,
  });

const end = (runId: string, status: "success" | "failed" = "success") =>
  db.update(runs).set({ status, completedAt: new Date() }).where(eq(runs.id, runId));

const ended = async (): Promise<string> => {
  const { id } = await launched();
  await end(id);
  return id;
};

/** Serves the run records a wake reads, beside the harness's models. */
const withRuns = async (request: Request): Promise<Response> => {
  const { pathname } = new URL(request.url);
  if (pathname === "/api/models") return modelsResponse();
  const id = /^\/api\/runs\/([^/]+)$/.exec(pathname)?.[1];
  return id
    ? Response.json({ id, status: "success", result: { answer: `result of ${id}` } })
    : Response.json({ object: "list", data: [], hasMore: false });
};

/** Wakes the conversation as the run's end does, and waits for whatever it started. */
async function wake(engine: ChatEngine, overrides?: PostChatOverrides) {
  const { deps } = h.platform(engine, { dispatch: withRuns, ...overrides });
  await wakeConversation(deps, { orgId: h.ctx.orgId, sessionId: SESSION });
  await settle();
}

/** Until no turn is left, those the last one woke included. */
async function settle() {
  while ((await drainTurns(5_000)) > 0);
}

const notices = (entries: readonly TranscriptEntry[]) =>
  entries.filter((entry) => entry.kind === "step" && parseTurnEnd(entry.data).runNotice);

const wakes = (entries: readonly TranscriptEntry[]) =>
  entries.filter((entry) => entry.kind === "step" && entry.type === "reprompt");

/** The runs the woken turns told, sorted; one told twice is there twice. */
const toldByTurns = (entries: readonly TranscriptEntry[]) =>
  wakes(entries)
    .flatMap((entry) =>
      entry.kind === "step" ? (entry.data.runs as { id: string }[]).map((run) => run.id) : [],
    )
    .sort();

/** The scripted engine, held until `open()`; `entered` settles once it runs. */
function heldEngine() {
  const { engine, calls } = scriptedEngine();
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const held: ChatEngine = async (input) => {
    entered.resolve();
    await gate.promise;
    return engine(input);
  };
  return { engine: held, calls, entered: entered.promise, open: () => gate.resolve() };
}

describe("a run's end in an idle conversation", () => {
  it("is told in a turn of its own, with no notice", async () => {
    await seed();
    const runId = await ended();
    const { engine, calls } = scriptedEngine("Voilà le résultat");
    await wake(engine);

    const entries = await h.entriesOf(SESSION);
    expect(entries.map((entry) => (entry.kind === "step" ? entry.type : entry.role))).toEqual([
      "user",
      "reprompt",
      "assistant",
      "turn_end",
    ]);
    expect(new Set((await h.turnIdsOf(SESSION)).slice(1)).size).toBe(1);

    expect(calls).toHaveLength(1);
    const prompt = calls[0]!.prompt;
    expect(prompt.kind).toBe("step");
    if (prompt.kind !== "step") return;
    expect(prompt.id).toBe(entries[1]!.id);
    expect(prompt.data).toMatchObject({
      reason: "runs_ended",
      runs: [{ id: runId, packageId: null, status: "success" }],
    });
    expect(String(prompt.data.text)).toContain(`result of ${runId}`);
    expect(calls[0]!.history.map((entry) => entry.id)).toEqual([entries[0]!.id]);
    expect(h.titleCalls).toHaveLength(0);
    expect((await h.sessionRow(SESSION))!.activeStreamId).toBeNull();
  });

  it("names the run as its agent is named, and takes it as told, whatever that name holds", async () => {
    for (const agentName of ['Aides "2026" {"status":"success"} ]}', "x".repeat(80_000)]) {
      await seed();
      const { id } = await launched({ agentName, packageId: null });
      await end(id);
      const { engine, calls } = scriptedEngine();
      await wake(engine);
      const prompt = calls[0]!.prompt;
      if (prompt.kind !== "step") throw new Error("expected a step");
      const name = agentName.slice(0, 200);
      expect(prompt.data.runs).toEqual([{ id, packageId: null, name, status: "success" }]);
      const line = String(prompt.data.text).split("\n")[1]!;
      expect(JSON.parse(line)).toMatchObject({ id, name });
      await wake(engine);
      expect(calls).toHaveLength(1);
      await db.delete(chatSessions).where(eq(chatSessions.id, SESSION));
    }
  });

  it("tells several runs in one turn, and names those still going", async () => {
    await seed();
    const [a, b] = [await ended(), await ended()];
    const { id: going } = await launched();
    const { engine, calls } = scriptedEngine();
    await wake(engine);

    expect(calls).toHaveLength(1);
    const entries = await h.entriesOf(SESSION);
    expect(toldByTurns(entries)).toEqual([a, b].sort());
    const [prompt] = wakes(entries);
    const text = String(prompt!.kind === "step" && prompt!.data.text);
    for (const id of [a, b, going]) expect(text).toContain(id);
    expect(text).toContain("a run launched now cannot wait for them");
  });

  it("starts one turn when the ends race, on one instance or several", async () => {
    await seed();
    const runs = [await ended(), await ended()];
    const { engine, calls } = scriptedEngine();
    const instances = [1, 2, 3].map(() => h.platform(engine, { dispatch: withRuns }).deps);
    await Promise.all(
      instances.map((deps) => wakeConversation(deps, { orgId: h.ctx.orgId, sessionId: SESSION })),
    );
    await settle();
    expect(calls).toHaveLength(1);
    const entries = await h.entriesOf(SESSION);
    expect(toldByTurns(entries)).toEqual(runs.sort());
    expect(notices(entries)).toHaveLength(0);
  });

  /** The prompt over runs whose results hold `sizes` bytes, in the order they ended. */
  async function promptOver(sizes: number[], packageId: string | null = null) {
    await seed();
    const resultOf = new Map<string, string>();
    for (const [i, size] of sizes.entries()) {
      const run = await launched({
        status: "success",
        completedAt: new Date(Date.now() - 60_000 + i * 100),
      });
      resultOf.set(run.id, "é".repeat(size / 2));
    }
    const { engine, calls } = scriptedEngine();
    await wake(engine, {
      dispatch: async (request) => {
        const id = /^\/api\/runs\/([^/]+)$/.exec(new URL(request.url).pathname)?.[1];
        return id
          ? Response.json({ id, packageId, status: "success", result: resultOf.get(id) })
          : withRuns(request);
      },
    });
    const prompt = calls[0]!.prompt;
    const text = String(prompt.kind === "step" && prompt.data.text);
    expect(Buffer.byteLength(text)).toBeLessThan(64 * 1024);
    // What follows the results survived the limit.
    expect(text).toContain("Carry on with what the user asked");
    const lines = [...resultOf.keys()].map((id) =>
      text.split("\n").find((line) => line.startsWith(`{"id":"${id}"`))!,
    );
    return lines.map((line) => !line.includes("Read it with `getRun`."));
  }

  it("keeps the results that fit, leaving to getRun only those that do not", async () => {
    // The third does not fit: the small ones after it still do.
    expect(await promptOver([28_000, 24_000, 28_000, 10, 10])).toEqual([
      true,
      true,
      false,
      true,
      true,
    ]);
  });

  it("counts what the runs left to getRun take", async () => {
    const kept = await promptOver(Array(50).fill(3_000), `@inline/${"x".repeat(180)}`);
    expect(kept).toHaveLength(50);
    expect(kept).toContain(false);
  });

  it("does nothing for a conversation deleted since", async () => {
    await seed();
    await ended();
    await db.delete(chatSessions).where(eq(chatSessions.id, SESSION));
    const { engine, calls } = scriptedEngine();
    await wake(engine);
    expect(calls).toHaveLength(0);
    expect(await h.allEntries()).toHaveLength(0);
  });
});

describe("a woken turn runs with the choices of the last send", () => {
  /** Two models taking a temperature, the first the default. */
  const twoModels = async (request: Request): Promise<Response> => {
    if (new URL(request.url).pathname !== "/api/models") return withRuns(request);
    const { data } = (await modelsResponse().json()) as { data: Array<Record<string, unknown>> };
    const generation = { ...(data[0]!.generation as object), temperature: "supported" };
    return Response.json({
      object: "list",
      hasMore: false,
      data: [
        { ...data[0], generation },
        { ...data[0], id: "model_chosen", is_default: false, generation },
      ],
    });
  };
  const send = async (engine: ChatEngine, overrides: PostChatOverrides) => {
    const res = await h.postChat(SESSION, undefined, engine, { dispatch: twoModels, ...overrides });
    expect(res.status, await res.clone().text()).toBe(202);
    await settle();
  };
  /** What the engine was handed of a turn's choices. */
  const choicesOf = (call: Parameters<ChatEngine>[0]) => ({
    model: call.presetId,
    generation: call.generation,
    inlineRunModel: call.platformMcp.inlineRunModel,
    language: /Reply in the user's language \((\w+)\)/.exec(call.system)?.[1],
  });
  const chosen = {
    headers: { "X-Chat-Locale": "en-US" },
    body: {
      modelId: "model_chosen",
      generation: { temperature: 0.3 },
      inline_runs_use_chat_model: true,
    },
  };

  it("its model, settings and language, and its inline runs on that model", async () => {
    const { engine, calls } = scriptedEngine();
    await send(engine, chosen);
    await ended();
    await wake(engine, { dispatch: twoModels });

    expect(calls).toHaveLength(2);
    expect(choicesOf(calls[1]!)).toEqual(choicesOf(calls[0]!));
    expect(choicesOf(calls[1]!)).toMatchObject({
      model: "model_chosen",
      generation: { temperature: 0.3 },
      inlineRunModel: { modelId: "model_chosen", generation: { temperature: 0.3 } },
      language: "en",
    });
    // Read, never written, by the woken turn: a second one runs the same.
    await ended();
    await wake(engine, { dispatch: twoModels });
    expect(choicesOf(calls[2]!)).toEqual(choicesOf(calls[0]!));
  });

  it("launches its inline runs on the chat's model, with its settings", async () => {
    const { engine: answer, calls } = scriptedEngine();
    const launches: unknown[] = [];
    const engine: ChatEngine = async (input) => {
      if (input.prompt.kind === "step") {
        const { headers, inlineRunModel, fetch } = input.platformMcp;
        await launchStartRun(
          { kind: "inline", manifest: { display_name: "Suite" }, prompt: "Continue." },
          { origin: "http://localhost", headers, fetch: fetch!, inlineRunModel },
        );
      }
      return answer(input);
    };
    await send(engine, chosen);
    await ended();
    await wake(engine, {
      dispatch: async (request) => {
        if (new URL(request.url).pathname !== "/api/runs/inline") return twoModels(request);
        launches.push(await request.json());
        return Response.json({ id: "run_inline", status: "pending" }, { status: 201 });
      },
    });
    expect(calls).toHaveLength(2);
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({
      modelId: "model_chosen",
      generation: { temperature: 0.3 },
    });
  });

  it("of the LAST send, whatever an earlier one or a refused one chose", async () => {
    const { engine, calls } = scriptedEngine();
    await send(engine, chosen);
    await send(engine, { body: { generation: { temperature: 0.9 } } });
    const refused = await h.postChat(SESSION, undefined, engine, {
      dispatch: twoModels,
      body: { modelId: "model_gone" },
    });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    // Refused once it holds the conversation, its file gone.
    const late = await h.postChat(SESSION, undefined, engine, {
      dispatch: twoModels,
      ...chosen,
      parts: [{ type: "file", url: "appfile://file_gone0001", mediaType: "text/plain" }],
      resolveChatAttachment: () => Promise.reject(notFound("File not found")),
    });
    expect(late.status).toBe(404);
    await ended();
    await wake(engine, { dispatch: twoModels });
    expect(calls).toHaveLength(3);
    expect(choicesOf(calls[2]!)).toEqual({
      model: MODEL_PRESET_ID,
      generation: { temperature: 0.9 },
      inlineRunModel: undefined,
      language: "fr",
    });
  });

  it("the defaults when the conversation stored none", async () => {
    await seed();
    expect((await h.sessionRow(SESSION))!.turnChoices).toBeNull();
    await ended();
    const { engine, calls } = scriptedEngine();
    await wake(engine, { dispatch: twoModels });
    expect(calls.map((call) => choicesOf(call).model)).toEqual([MODEL_PRESET_ID]);
    expect(calls[0]!.platformMcp.inlineRunModel).toBeUndefined();
  });

  it("never on another model when the chosen one is gone: the notice alone", async () => {
    const { engine, calls } = scriptedEngine();
    await send(engine, chosen);
    await ended();
    await wake(engine);
    expect(calls).toHaveLength(1);
    expect(notices(await h.entriesOf(SESSION))).toHaveLength(1);
  });

  it("leaves the runs owed when a send changed them after it read them", async () => {
    await seed();
    await ended();
    const { engine, calls } = scriptedEngine();
    let models = 0;
    const dispatch = async (request: Request) => {
      if (new URL(request.url).pathname === "/api/models" && ++models === 1) {
        await db
          .update(chatSessions)
          .set({ turnChoices: { modelId: "model_chosen" } })
          .where(eq(chatSessions.id, SESSION));
      }
      return twoModels(request);
    };
    await wake(engine, { dispatch });
    expect(calls).toHaveLength(0);
    expect(notices(await h.entriesOf(SESSION))).toHaveLength(0);
    await wake(engine, { dispatch });
    expect(calls.map((call) => call.presetId)).toEqual(["model_chosen"]);
  });
});

describe("a run's end while a turn generates", () => {
  it("waits, and is told in one turn when that turn ends", async () => {
    await seed();
    const [a, b] = [await launched(), await launched()];
    const { engine, calls, entered, open } = heldEngine();
    const overrides = { dispatch: withRuns };
    expect((await h.postChat(SESSION, undefined, engine, overrides)).status).toBe(202);
    await entered;

    await end(a.id);
    await wakeConversation(h.platform(engine, overrides).deps, {
      orgId: h.ctx.orgId,
      sessionId: SESSION,
    });
    await end(b.id, "failed");
    expect(wakes(await h.entriesOf(SESSION))).toHaveLength(0);

    open();
    await settle();
    expect(calls).toHaveLength(2);
    const entries = await h.entriesOf(SESSION);
    expect(wakes(entries)).toHaveLength(1);
    expect(toldByTurns(entries)).toEqual([a.id, b.id].sort());
  });

  it("is told without a turn when a person stopped that one", async () => {
    await seed();
    const run = await launched();
    const { engine, calls, entered, open } = heldEngine();
    await h.postChat(SESSION, undefined, engine, { dispatch: withRuns });
    await entered;
    await end(run.id);
    abortTurn((await h.sessionRow(SESSION))!.activeStreamId!);
    open();
    await settle();
    expect(calls).toHaveLength(1);
    expect(notices(await h.entriesOf(SESSION))).toHaveLength(1);
  });

  it("wakes again when a run a woken turn launched ends in its turn", async () => {
    await seed();
    await ended();
    const { engine: answer, calls } = scriptedEngine();
    const engine: ChatEngine = async (input) => {
      if (calls.length === 0) await ended();
      return answer(input);
    };
    await wake(engine);
    expect(calls).toHaveLength(2);
    expect(wakes(await h.entriesOf(SESSION))).toHaveLength(2);
  });
});

describe("a woken turn is a turn like another", () => {
  it("refuses a message sent while it generates, and stops as any turn", async () => {
    await seed();
    await ended();
    const { engine, calls, entered, open } = heldEngine();
    const waking = wake(engine);
    await entered;
    const refused = await h.postChat(SESSION, undefined, engine, { dispatch: withRuns });
    expect(refused.status).toBe(409);
    expect(asRecordOrNull(await refused.json())?.code).toBe("chat_turn_in_flight");

    abortTurn((await h.sessionRow(SESSION))!.activeStreamId!);
    open();
    await waking;
    expect(calls).toHaveLength(1);
    expect(calls[0]!.abortSignal!.aborted).toBe(true);
  });

  it("racing a message, leaves one turn at a time and loses neither", async () => {
    await seed();
    const runId = await ended();
    const { engine, calls } = scriptedEngine();
    const send = () =>
      h.postChat(SESSION, undefined, engine, {
        dispatch: withRuns,
        parts: [{ type: "text", text: "et ceci" }],
      });
    const messages = async () =>
      (await h.entriesOf(SESSION)).filter((entry) => JSON.stringify(entry).includes("et ceci"));
    let [sent] = await Promise.all([send(), wake(engine)]);
    await settle();
    if (sent.status !== 202) {
      // Refused whole: nothing of it is stored, and sent again after that turn it passes, as the
      // page does (`conversation-runtime.test.tsx`).
      expect(asRecordOrNull(await sent.json())?.code).toBe("chat_turn_in_flight");
      expect(await messages()).toHaveLength(0);
      sent = await send();
      await settle();
    }
    expect(sent.status).toBe(202);
    expect(await messages()).toHaveLength(1);
    const entries = await h.entriesOf(SESSION);
    expect(toldByTurns(entries)).toEqual([runId]);
    expect(notices(entries)).toHaveLength(0);
    expect(calls).toHaveLength(2);
  });
});

describe("a woken turn that fails", () => {
  it("has told its runs all the same, and wakes no other, once its error is stored", async () => {
    await seed();
    const runId = await ended();
    let turns = 0;
    const engine: ChatEngine = async ({ sink, slot }) => {
      turns += 1;
      slot.release();
      const data = { finish_reason: "error", error: { message: "model down" } };
      await sink.append({ kind: "step", type: "turn_end", level: "error", data });
      return { finishReason: "error", answerText: "" };
    };
    const { deps } = h.platform(engine, { dispatch: withRuns });
    await wakeConversation(deps, { orgId: h.ctx.orgId, sessionId: SESSION });
    await settle();
    await sweepOwedConversations(deps, new Date(Date.now() + 1_000));
    await settle();
    expect(turns).toBe(1);
    const entries = await h.entriesOf(SESSION);
    expect(toldByTurns(entries)).toEqual([runId]);
    expect(notices(entries)).toHaveLength(0);
    expect((await h.sessionRow(SESSION))!.activeStreamId).toBeNull();
  });

  it(`is tried again when it never closed, then told by the notice past ${MAX_WOKEN_TURNS}`, async () => {
    await seed();
    await ended();
    let turns = 0;
    await wake(async () => {
      turns += 1;
      throw new Error("no engine");
    });
    expect(turns).toBe(MAX_WOKEN_TURNS);
    expect(notices(await h.entriesOf(SESSION))).toHaveLength(1);
  });

  it("wakes the conversation again when its process died in the middle", async () => {
    await seed();
    const runId = await ended();
    // What the dead process left: the prompt, and the marker of a turn nobody runs.
    const turnId = "trn_00000000000000000000000000000002";
    const data = { reason: RUNS_ENDED_REASON, text: "", runs: [{ id: runId }] };
    await transcriptService.append(h.ctx.orgId, { chatSessionId: SESSION, turnId }, [
      { kind: "step", type: "reprompt", level: "info", data },
    ]);
    const mark = (updatedAt: Date) =>
      db
        .update(chatSessions)
        .set({ activeStreamId: turnId, updatedAt })
        .where(eq(chatSessions.id, SESSION));
    const { engine, calls } = scriptedEngine();
    const { deps } = h.platform(engine, { dispatch: withRuns });
    const sweep = async () => {
      await sweepOwedConversations(deps, new Date(Date.now() + 1_000));
      await settle();
    };
    await mark(new Date());
    await sweep();
    expect(calls).toHaveLength(0);

    await mark(new Date(Date.now() - STALE_MARKER_MIN_AGE_MS - 1_000));
    await sweep();
    await sweep();
    expect(calls).toHaveLength(1);
    expect(notices(await h.entriesOf(SESSION))).toHaveLength(0);
  });
});

describe("what a woken turn reads once it claimed the conversation", () => {
  it("is nothing past its own prompt, so no failed read loses the end", async () => {
    await seed();
    const runId = await ended();
    let prompted = false;
    const { engine, calls } = scriptedEngine();
    await wake(engine, {
      transcript: {
        ...transcriptService,
        append: async (orgId, owner, entries, tx) => {
          prompted ||= entries.some((entry) => entry.kind === "step" && entry.type === "reprompt");
          return transcriptService.append(orgId, owner, entries, tx);
        },
        list: (...args) =>
          prompted ? Promise.reject(new Error("database gone")) : transcriptService.list(...args),
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.history).toHaveLength(1);
    expect(toldByTurns(await h.entriesOf(SESSION))).toEqual([runId]);
  });

  /** The prompt when the reads of a run settle as `read` does, at most `readsTimeoutMs`. */
  async function promptWhen(read: () => Promise<Response>, readsTimeoutMs?: number) {
    await seed();
    const runId = await ended();
    const turnId = "trn_00000000000000000000000000000002";
    await db
      .update(chatSessions)
      .set({ activeStreamId: turnId, updatedAt: new Date() })
      .where(eq(chatSessions.id, SESSION));
    const { prompt } = await openWokenTurn({
      transcript: transcriptService,
      conversation: { orgId: h.ctx.orgId, sessionId: SESSION },
      turnId,
      history: [],
      client: { origin: "http://localhost", headers: {}, fetch: read as unknown as typeof fetch },
      ...(readsTimeoutMs !== undefined && { readsTimeoutMs }),
    });
    return { runId, text: String(prompt.data.text) };
  }

  for (const [name, read, timeoutMs] of [
    ["hangs", () => new Promise<Response>(() => {}), 50],
    ["throws", () => Promise.reject(new Error("no answer")), undefined],
  ] as const) {
    it(`tells the bare run when its read ${name}`, async () => {
      const { runId, text } = await promptWhen(read, timeoutMs);
      expect(text).toContain(
        JSON.stringify({ id: runId, packageId: null, status: "success", done: true }),
      );
    });
  }
});

describe("a refusal no wait clears leaves the notice alone", () => {
  for (const [code, status] of [
    ["usage_limit", 402],
    ["rate_limited", 429],
    ["gate_unavailable", 503],
  ] as const) {
    it(`when the usage gate refuses, with a ${status}`, async () => {
      await seed();
      await ended();
      const { engine, calls } = scriptedEngine();
      await wake(engine, {
        checkUsageAllowed: async () => ({ code, message: "no credit left", status }),
      });
      expect(calls).toHaveLength(0);
      const entries = await h.entriesOf(SESSION);
      expect(notices(entries)).toHaveLength(1);
      expect(wakes(entries)).toHaveLength(0);
      expect((await h.sessionRow(SESSION))!.activeStreamId).toBeNull();
    });
  }

  it(`past ${MAX_WOKEN_TURNS} woken turns, until a person writes`, async () => {
    await seed();
    const { engine, calls } = scriptedEngine();
    for (let i = 0; i < MAX_WOKEN_TURNS + 2; i++) {
      await ended();
      await wake(engine);
    }
    expect(calls).toHaveLength(MAX_WOKEN_TURNS);
    expect(notices(await h.entriesOf(SESSION))).toHaveLength(2);

    await h.postChat(SESSION, undefined, engine, { dispatch: withRuns });
    await settle();
    await ended();
    await wake(engine);
    expect(calls).toHaveLength(MAX_WOKEN_TURNS + 2);
  });
});

describe("a refusal that may pass", () => {
  const ref = () => ({ orgId: h.ctx.orgId, sessionId: SESSION });
  const later = () => new Date(Date.now() + 1_000);
  const held: PiChatSlot[] = [];
  /** Every slot a turn could take. */
  const fill = () => {
    for (let slot = acquirePiChatSlot(); slot; slot = acquirePiChatSlot()) held.push(slot);
  };
  const free = () => {
    for (const slot of held.splice(0)) slot.release();
  };
  const setCap = (cap: number | undefined) => {
    if (cap === undefined) delete process.env.CHAT_PI_MAX_CONCURRENCY;
    else process.env.CHAT_PI_MAX_CONCURRENCY = String(cap);
    _resetChatEnvForTests();
  };
  afterEach(() => {
    free();
    setCap(undefined);
  });

  type Deps = ReturnType<typeof h.platform>["deps"];
  /** Refuses the wake's own dispatch once, as `answer` says. */
  const refusingOnce = (deps: Deps, answer: () => Response): Deps => {
    let refused = false;
    return {
      ...deps,
      dispatch: async (request) => {
        if (refused || !request.url.endsWith("/chat")) return deps.dispatch(request);
        refused = true;
        return answer();
      },
    };
  };

  const transient: [string, (deps: Deps) => Deps][] = [
    [
      "a rate limit",
      (deps) => refusingOnce(deps, () => Response.json({ code: "rate_limited" }, { status: 429 })),
    ],
    ["a 5xx", (deps) => refusingOnce(deps, () => new Response("boom", { status: 503 }))],
    [
      "a dispatch that throws",
      (deps) =>
        refusingOnce(deps, () => {
          throw new Error("no answer");
        }),
    ],
    [
      "no free slot",
      (deps) => {
        fill();
        return deps;
      },
    ],
  ];
  for (const [name, refusing] of transient) {
    it(`leaves the runs to the sweep: ${name}`, async () => {
      await seed();
      const runId = await ended();
      const { engine, calls } = scriptedEngine();
      const deps = refusing(h.platform(engine, { dispatch: withRuns }).deps);
      await wakeConversation(deps, ref());
      expect(notices(await h.entriesOf(SESSION))).toHaveLength(0);

      free();
      await sweepOwedConversations(deps, later());
      await settle();
      expect(calls).toHaveLength(1);
      expect(toldByTurns(await h.entriesOf(SESSION))).toEqual([runId]);
    });
  }

  it("posts the notice alone once the end waited long enough, and that one only", async () => {
    await seed();
    await launched({ status: "success", completedAt: new Date(Date.now() - TURN_WAIT_MS - 1_000) });
    const recent = await ended();
    const { engine, calls } = scriptedEngine();
    const { deps } = h.platform(engine, { dispatch: withRuns });
    fill();
    await wakeConversation(deps, ref());
    expect(notices(await h.entriesOf(SESSION))).toHaveLength(1);
    free();
    await wakeConversation(deps, ref());
    await settle();
    expect(calls).toHaveLength(1);
    const entries = await h.entriesOf(SESSION);
    expect(notices(entries)).toHaveLength(1);
    expect(toldByTurns(entries)).toEqual([recent]);
  });

  it("ends the sweep's tries for want of a slot, the ends that waited too long still told", async () => {
    // The oldest first: it is the one tried, and the last is told without a try.
    const ages = [TURN_WAIT_MS + 3_000, TURN_WAIT_MS + 2_000, 60_000];
    const sessions = ages.map((_, i) => `chs_${String(i).repeat(32)}`);
    for (const [i, age] of ages.entries()) {
      await h.seedTurn(sessions[i]!, [h.ctx.defaultSpaceId], [userText("lance")]);
      await launched({
        status: "success",
        completedAt: new Date(Date.now() - age),
        originChatSessionId: sessions[i]!,
      });
    }
    const { engine } = scriptedEngine();
    const { deps } = h.platform(engine, { dispatch: withRuns });
    let tried = 0;
    fill();
    await sweepOwedConversations({
      ...deps,
      dispatch: (request) => {
        if (request.url.endsWith("/chat")) tried += 1;
        return deps.dispatch(request);
      },
    });
    expect(tried).toBe(1);
    const told = await Promise.all(sessions.map(async (id) => notices(await h.entriesOf(id))));
    expect(told.map((entries) => entries.length)).toEqual([1, 1, 0]);
  });

  it("leaves the last slot to a person's message", async () => {
    setCap(2);
    const other = `chs_${"b".repeat(32)}`;
    for (const id of [SESSION, other]) {
      await h.seedTurn(id, [h.ctx.defaultSpaceId], [userText("lance")]);
      await launched({ status: "success", completedAt: new Date(), originChatSessionId: id });
    }
    const { engine, calls, entered, open } = heldEngine();
    const { deps } = h.platform(engine, { dispatch: withRuns });
    await sweepOwedConversations(deps, later());
    await entered;
    const person = await h.postChat(`chs_${"c".repeat(32)}`, undefined, engine, {
      dispatch: withRuns,
    });
    expect(person.status).toBe(202);
    open();
    await settle();
    expect(calls).toHaveLength(2);
    await sweepOwedConversations(deps, later());
    await settle();
    expect(calls).toHaveLength(3);
  });

  it("runs on the only slot of a cap of one", async () => {
    setCap(1);
    await seed();
    await ended();
    const { engine, calls } = scriptedEngine();
    await wake(engine);
    expect(calls).toHaveLength(1);
  });
});

describe("an end no process handled", () => {
  it("is told all the same hours later", async () => {
    await seed();
    const { id } = await launched({
      status: "success",
      completedAt: new Date(Date.now() - 6 * 3_600_000),
    });
    const { engine, calls } = scriptedEngine();
    await sweepOwedConversations(h.platform(engine, { dispatch: withRuns }).deps);
    await settle();
    expect(calls).toHaveLength(1);
    expect(toldByTurns(await h.entriesOf(SESSION))).toEqual([id]);
  });

  it("is found by the sweep, and told once", async () => {
    await seed();
    await ended();
    const { engine, calls } = scriptedEngine();
    const { deps } = h.platform(engine, { dispatch: withRuns });
    await sweepOwedConversations(deps);
    expect(calls).toHaveLength(0);

    const later = new Date(Date.now() + 1_000);
    await sweepOwedConversations(deps, later);
    await settle();
    await sweepOwedConversations(deps, later);
    await settle();
    expect(calls).toHaveLength(1);
    expect(toldByTurns(await h.entriesOf(SESSION))).toHaveLength(1);
  });

  it("is left to the next process once this one stops", async () => {
    await seed();
    await ended();
    const { engine, calls } = scriptedEngine();
    const { deps } = h.platform(engine, { dispatch: withRuns });
    stopWakes();
    try {
      await wakeConversation(deps, { orgId: h.ctx.orgId, sessionId: SESSION });
      expect(await h.entriesOf(SESSION)).toHaveLength(1);
    } finally {
      startWakes(deps);
    }
    expect(calls).toHaveLength(0);
    await wake(engine);
    expect(calls).toHaveLength(1);
  });
});

describe("the wake's bearer", () => {
  it("opens nothing once its dispatch settled", async () => {
    await seed();
    await ended();
    const { engine, calls } = scriptedEngine();
    const { app } = h.platform(engine, { dispatch: withRuns });
    const authorization = await withWakeBearer(
      { user: h.ctx.user, sessionId: SESSION },
      async (value) => value,
    );
    const res = await app.request(`/api/orgs/${h.ctx.orgId}/chat`, {
      method: "POST",
      headers: { authorization },
    });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});
