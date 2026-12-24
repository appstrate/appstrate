// SPDX-License-Identifier: Apache-2.0

/** What `loadRunHistory` reads of the turns a run continues, and whose reasoning it hands back. */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { isEmbeddedDb } from "@appstrate/db/client";
import { transcriptEntries } from "@appstrate/db/schema";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import type { ConversationTurn, RunContinuation } from "../../../src/services/run-continuation.ts";
import { loadRunHistory } from "../../../src/services/run-launcher/run-history.ts";
import type { AppstrateRunPlan } from "../../../src/services/run-launcher/types.ts";
import {
  appendTranscriptEntries,
  appendTranscriptEntry,
} from "../../../src/services/state/transcript.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedTurn } from "../../helpers/conversation-fixtures.ts";
import { countTestSelects, db, truncateAll } from "../../helpers/db.ts";
import { seedAgent, seedOrgModelProviderKey } from "../../helpers/seed.ts";

const MODEL = {
  providerId: "openai",
  apiShape: "openai-responses",
  baseUrl: "https://api.openai.com/v1",
  modelId: "gpt-6-sol",
  aliasId: "preset-1",
  apiKey: "unused",
  label: "GPT",
} as unknown as AppstrateRunPlan["llmConfig"];

const said = (content: string): TranscriptEntryBody => ({
  kind: "message",
  role: "assistant",
  model: "gpt-6-sol",
  parts: [{ type: "text", content }],
});
const instructions = (content: string): TranscriptEntryBody => ({
  kind: "message",
  role: "system",
  parts: [{ type: "text", content }],
});
const summary = (keptFrom?: string): TranscriptEntryBody => ({
  kind: "step",
  type: "compaction",
  level: "info",
  data: { summary: "So far.", ...(keptFrom ? { kept_from_entry_id: keptFrom } : {}) },
});

describe("loadRunHistory", () => {
  let ctx: TestContext;
  let agentId: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "history" });
    agentId = `@${ctx.org.slug}/assistant`;
    await seedAgent({ id: agentId, orgId: ctx.orgId });
  });

  /**
   * Three turns, each its task, an answer, then what `ending` records before the next one starts;
   * the turns, and the id of each answer.
   */
  async function conversation(
    over: Partial<Parameters<typeof seedTurn>[2]> = {},
    ending: (turn: { at: number; runId: string; answer: string }) => Promise<unknown> = async () =>
      undefined,
  ) {
    const answers: string[] = [];
    const turns: ConversationTurn[] = [];
    let previous: Awaited<ReturnType<typeof seedTurn>> | undefined;
    for (const [at, text] of ["one", "two", "three"].entries()) {
      previous = await seedTurn(ctx, agentId, {
        ...(previous ? { previous } : {}),
        modelId: "preset-1",
        ...over,
      });
      const answer = await append(previous.id, said(text));
      await ending({ at, runId: previous.id, answer });
      answers.push(answer);
      turns.push({ ...previous, runId: previous.id, fileValues: [] });
    }
    return { answers, turns: turns as unknown as RunContinuation["turns"] };
  }

  const append = async (runId: string, entry: TranscriptEntryBody) =>
    String(await appendTranscriptEntry({ orgId: ctx.orgId }, { runId }, entry));

  /** 10 MB, in the entries `body` makes. */
  const fill = (runId: string, body: (content: string) => TranscriptEntryBody = said) =>
    appendTranscriptEntries(
      { orgId: ctx.orgId },
      { runId },
      Array.from({ length: 20 }, () => body("x".repeat(500_000))),
    );

  const load = (turns: RunContinuation["turns"], model = MODEL) =>
    loadRunHistory({ orgId: ctx.orgId }, { conversationId: turns[0].runId, turns }, model);

  const textsOf = async (loading: ReturnType<typeof load>) =>
    (await loading).history.entries.flatMap((entry) =>
      entry.kind === "message" && entry.role === "assistant"
        ? entry.parts.map((part) => (part.type === "text" ? part.content : ""))
        : [],
    );

  it("reads no turn older than the one that holds what the newest summary kept", async () => {
    const { answers, turns } = await conversation();
    await append(turns[2]!.runId, summary(answers[1]));
    // The first turn could not be read any more: nothing asks for it.
    await db.delete(transcriptEntries).where(eq(transcriptEntries.runId, turns[0].runId));
    expect(await textsOf(load(turns))).toEqual(["two", "three"]);
  });

  it("goes back past an older summary to what the newest kept", async () => {
    const { answers, turns } = await conversation();
    await append(turns[1]!.runId, summary(answers[1]));
    await append(turns[2]!.runId, summary(answers[0]));
    expect(await textsOf(load(turns))).toEqual(["one", "two", "three"]);
  });

  it("holds nothing older than what the newest summary kept", async () => {
    const { answers, turns } = await conversation();
    await append(turns[2]!.runId, summary(answers[2]));
    const { entries } = (await load(turns)).history;
    expect(entries[0]!.id).toBe(answers[2]!);
    expect(entries).toHaveLength(2);
  });

  it("stops at 16 MiB since the newest summary, and says what to do", async () => {
    const whole = await conversation({}, async ({ at, runId }) => at !== 1 && fill(runId));
    await expect(load(whole.turns)).rejects.toThrow(
      /more than 16 MiB[\s\S]*Continue an earlier run[\s\S]*without `previous_response_id`/,
    );
    const { turns } = await conversation({}, async ({ at, runId, answer }) =>
      at === 1 ? append(runId, summary(answer)) : fill(runId),
    );
    // Their anchors are nowhere: the summary before them is the newest one that can be used.
    await append(turns[2]!.runId, summary("999999999"));
    await append(turns[2]!.runId, summary("entry_9"));
    expect((await textsOf(load(turns)))[0]).toBe("two");
    // What a summary replaced does not count, in its own turn either.
    await fill(turns[2]!.runId);
    const kept = await append(turns[2]!.runId, said("four"));
    await append(turns[2]!.runId, summary(kept));
    expect(await textsOf(load(turns))).toEqual(["four"]);
  });

  it("reads the whole conversation when a summary does not say what it kept", async () => {
    const { turns } = await conversation();
    await append(turns[2]!.runId, summary());
    expect(await textsOf(load(turns))).toEqual(["one", "two", "three"]);
  });

  it("reads a turn of many entries whole, in order", async () => {
    const many = Array.from({ length: 70 }, (_, at) => `line ${at}`);
    const { turns } = await conversation({}, async ({ at, runId }) =>
      at === 1
        ? appendTranscriptEntries({ orgId: ctx.orgId }, { runId }, many.map(said))
        : undefined,
    );
    expect(await textsOf(load(turns))).toEqual(["one", "two", ...many, "three"]);
  });

  it.skipIf(!isEmbeddedDb)("reads any number of turns in one query", async () => {
    const { turns } = await conversation({}, async ({ runId }) =>
      appendTranscriptEntries({ orgId: ctx.orgId }, { runId }, Array(40).fill(said("line"))),
    );
    expect(await countTestSelects(() => load(turns))).toBe(1);
  });

  it("neither gives nor counts the system instructions each turn stated", async () => {
    const { turns } = await conversation({}, async ({ runId }) => fill(runId, instructions));
    const { entries } = (await load(turns)).history;
    expect(entries.map((entry) => entry.kind === "message" && entry.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
  });

  it("refuses a conversation one turn of which lost its transcript", async () => {
    const { turns } = await conversation();
    await db.delete(transcriptEntries).where(eq(transcriptEntries.runId, turns[1]!.runId));
    await expect(load(turns)).rejects.toThrow(`run '${turns[1]!.runId}' has no transcript left`);
  });

  it("gives reasoning back to the model that wrote it, on the connection it was served by", async () => {
    const key = await seedOrgModelProviderKey({ orgId: ctx.orgId, providerId: "openai" });
    const { turns } = await conversation({ modelCredentialId: key.id });
    const own = async (over: Partial<typeof MODEL>) => {
      const { entries, host } = (await load(turns, { ...MODEL, credentialId: key.id, ...over }))
        .history;
      const answer = entries.find((entry) => entry.kind === "message" && entry.role !== "user");
      return host.byRunningModel(answer as Parameters<typeof host.byRunningModel>[0]);
    };
    expect(await own({})).toBe(true);
    expect(await own({ credentialId: crypto.randomUUID() })).toBe(false);
    expect(await own({ aliasId: "preset-2" })).toBe(false);
    expect(await own({ modelId: "gpt-5.6-sol" })).toBe(false);
    expect(await own({ aliased: true })).toBe(false);
  });
});
