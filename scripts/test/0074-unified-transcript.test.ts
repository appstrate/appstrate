// SPDX-License-Identifier: Apache-2.0

/**
 * Migration `0074`: every conversation stored as `chat_messages` becomes the transcript entries
 * the chat writes now, its read watermarks become entry ids, and the run log rows are deleted.
 * Every entry is a stored entry; the converted history replays; a dry run writes nothing; an
 * interrupted run resumes; a second run writes nothing; the boot guard counts what is left.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { db, toRows } from "@appstrate/db/client";
import {
  chatMessages,
  chatSessions,
  runLogs,
  transcriptEntries,
  type ChatMessageContent,
} from "@appstrate/db/schema";
import { transcriptEntryBodySchema, type TranscriptEntry } from "@appstrate/core/transcript";
import {
  convertConversation,
  runUnifiedTranscript,
  type StoredChatMessage,
} from "../migration/0074-unified-transcript.ts";
import {
  assertNoPendingDataScripts,
  PENDING_DATA_SCRIPTS,
} from "../../apps/api/src/lib/boot-guards/pending-data-scripts.ts";
import { truncateAll } from "../../apps/api/test/helpers/db.ts";
import { createTestContext, type TestContext } from "../../apps/api/test/helpers/auth.ts";
import { seedPackage, seedRun, seedRunLog } from "../../apps/api/test/helpers/seed.ts";

/**
 * The chat's replay (`pi-chat/transcript-session.ts`), imported by a computed specifier: its
 * module graph needs the DOM lib, which the scripts' program (`scripts/tsconfig.json`) leaves out.
 */
interface ChatReplay {
  resolveSummaryCheckpoint(
    entries: readonly TranscriptEntry[],
  ): { startIndex: number; text: string; tokensBefore: number } | undefined;
  buildConversationHistory(
    entries: readonly TranscriptEntry[],
    model: { api: string; provider: string; model: string },
    options: Record<string, unknown>,
  ): {
    origins: string[];
    summary?: { text: string; tokensBefore: number };
    toolCallCount: number;
    toolResultCount: number;
  };
}
const REPLAY_MODULE = "../../packages/module-chat/src/pi-chat/transcript-session.ts";
const { buildConversationHistory, resolveSummaryCheckpoint } = (await import(
  `${REPLAY_MODULE}`
)) as ChatReplay;

const ENTRY = PENDING_DATA_SCRIPTS.find(
  (e) => e.script === "scripts/migration/0074-unified-transcript.ts",
)!;

const pending = async () => {
  const err = await assertNoPendingDataScripts(null, [ENTRY]).then(
    () => null,
    (e: Error) => e,
  );
  return err === null ? 0 : Number(/: (\d+) pending/.exec(err.message)![1]);
};

const FILE_URI = "appfile://file_abcdefgh12";

/** A user message: a resumed integration, typed text and an attachment. */
const userWithFile = (spaceId: string): ChatMessageContent => ({
  role: "user",
  parts: [
    { type: "text", text: "Bonjour" },
    {
      type: "file",
      url: FILE_URI,
      mediaType: "application/pdf",
      filename: "a.pdf",
      providerMetadata: { appstrate: { size: 12, spaceId } },
    },
  ],
  metadata: {
    appstrate: { resume: { packageId: "@acme/gmail", name: "Gmail", icon: "lucide:mail" } },
  },
});

/** An assistant message over three steps: every tool part state the chat stored. */
const assistantWithTools = (spaceId: string): ChatMessageContent => ({
  role: "assistant",
  parts: [
    { type: "step-start" },
    { type: "reasoning", text: "Je réfléchis" },
    { type: "text", text: "Je lance" },
    {
      type: "tool-run_and_wait",
      toolCallId: "c1",
      state: "output-available",
      input: { agent: "@acme/triage" },
      output: { content: [{ type: "text", text: JSON.stringify({ id: "run_launched1" }) }] },
      callProviderMetadata: { appstrate: { lookup: true } },
      resultProviderMetadata: { appstrate: { durationMs: 12.6, actedSpaceIds: [spaceId] } },
    },
    { type: "step-start" },
    {
      type: "dynamic-tool",
      toolName: "search",
      toolCallId: "c2",
      state: "output-error",
      input: { q: "x" },
      errorText: "boom",
    },
    {
      type: "tool-delete_agent",
      toolCallId: "c3",
      state: "output-denied",
      input: {},
      approval: { id: "a1", approved: false, reason: "non" },
    },
    { type: "tool-list_files", toolCallId: "c4", state: "input-available", input: {} },
    { type: "step-start" },
    { type: "text", text: "Fini" },
  ],
  metadata: {
    appstrate: {
      turn: {
        finishReason: "tool-calls",
        stepCount: 3,
        maxSteps: 20,
        maxStepsReached: false,
        modelId: "preset_1",
        modelLabel: "Claude",
        connectionLabel: "Perso",
        context: { tokens: 100, window: 1000, compactAt: 800 },
      },
    },
  },
});

const launch: ChatMessageContent = {
  role: "user",
  parts: [
    { type: "data-agent-prompt", data: { name: "triage", title: "Trier" } },
    { type: "text", text: "Trie mes mails" },
  ],
};

/** A failed reply that summarized the history before the launch it answers. */
const summarized = (keptFrom: { messageId: string; offset: number }): ChatMessageContent => ({
  role: "assistant",
  parts: [{ type: "step-start" }, { type: "text", text: "Partiel" }],
  metadata: {
    appstrate: {
      turn: {
        finishReason: "error",
        errorCategory: "rate_limited",
        errorRetryable: true,
        requestId: "req_1",
        stepCount: 1,
        maxSteps: 20,
        maxStepsReached: false,
        summary: { text: "Résumé", keptFrom, tokensBefore: 5000 },
      },
    },
  },
});

const notice = (runId: string): ChatMessageContent => ({
  role: "assistant",
  parts: [
    {
      type: "text",
      text: `📦 Le run [\`${runId}\`](/agents/@mig0074/triage/runs/${runId}) s'est terminé (success) après la fin du tour qui l'avait lancé.`,
    },
  ],
});

const message = (
  seq: number,
  messageId: string,
  content: ChatMessageContent,
): StoredChatMessage => ({
  seq,
  messageId,
  content,
});

describe("convertConversation (0074)", () => {
  it("maps every part kind, groups turns and anchors the summary", () => {
    const converted = convertConversation("chs_x", [
      message(1, "u1", userWithFile("spc_1")),
      message(2, "a1", assistantWithTools("spc_1")),
      message(3, "run_notice_run_1", notice("run_1")),
      message(4, "u2", launch),
      message(5, "a2", summarized({ messageId: "u2", offset: 0 })),
    ]);
    if (!converted.ok) throw new Error(JSON.stringify(converted.problems));
    const bodies = converted.entries.map((planned) => planned.entry);
    for (const body of bodies) expect(transcriptEntryBodySchema.safeParse(body).success).toBe(true);
    expect(bodies[0]).toEqual({
      kind: "message",
      role: "user",
      parts: [
        {
          type: "integration_resumed",
          packageId: "@acme/gmail",
          name: "Gmail",
          icon: "lucide:mail",
        },
        { type: "text", content: "Bonjour" },
        {
          type: "file",
          uri: FILE_URI,
          mime_type: "application/pdf",
          name: "a.pdf",
          size: 12,
          spaceId: "spc_1",
        },
      ],
    });
    expect(bodies[1]).toEqual({
      kind: "message",
      role: "assistant",
      parts: [
        { type: "reasoning", content: "Je réfléchis" },
        { type: "text", content: "Je lance" },
        {
          type: "tool_call",
          id: "c1",
          name: "run_and_wait",
          arguments: { agent: "@acme/triage" },
          lookup: true,
        },
      ],
      finish_reason: "tool_call",
    });
    expect(bodies[2]).toEqual({
      kind: "message",
      role: "tool",
      parts: [
        {
          type: "tool_call_response",
          id: "c1",
          response: { content: [{ type: "text", text: JSON.stringify({ id: "run_launched1" }) }] },
          is_error: false,
          duration_ms: 13,
          acted_space_ids: ["spc_1"],
          runId: "run_launched1",
        },
      ],
    });
    expect(bodies[3]).toMatchObject({
      role: "assistant",
      parts: [
        { type: "tool_call", id: "c2", name: "search" },
        { type: "tool_call", id: "c3", name: "delete_agent" },
        { type: "tool_call", id: "c4", name: "list_files" },
      ],
    });
    // The pending call (c4) has no response.
    expect(bodies[4]).toMatchObject({
      role: "tool",
      parts: [{ id: "c2", response: "boom", is_error: true }],
    });
    expect(bodies[5]).toMatchObject({
      role: "tool",
      parts: [{ id: "c3", response: "non", is_error: true }],
    });
    expect(bodies[6]).toEqual({
      kind: "message",
      role: "assistant",
      parts: [{ type: "text", content: "Fini" }],
      finish_reason: "stop",
    });
    expect(bodies[7]).toEqual({
      kind: "step",
      type: "turn_end",
      level: "info",
      data: {
        finish_reason: "tool_call",
        model_id: "preset_1",
        model_label: "Claude",
        connection_label: "Perso",
        step_count: 3,
        tool_step_budget: 20,
        tool_step_budget_reached: false,
        context: { tokens: 100, window: 1000, compact_at: 800 },
      },
    });
    expect(bodies[8]).toMatchObject({ role: "assistant", parts: [{ type: "text" }] });
    expect(bodies[9]).toEqual({
      kind: "message",
      role: "user",
      parts: [
        { type: "agent_launch", name: "triage", title: "Trier", instructions: "Trie mes mails" },
        { type: "text", content: "Trie mes mails" },
      ],
    });
    expect(bodies[11]).toMatchObject({
      kind: "step",
      type: "compaction",
      data: { summary: "Résumé", tokens_before: 5000 },
    });
    expect(converted.entries[11]!.keptFrom).toBe(9);
    expect(bodies[12]).toMatchObject({
      type: "turn_end",
      data: {
        finish_reason: "error",
        error_category: "rate_limited",
        error_retryable: true,
        request_id: "req_1",
      },
    });

    const turns = converted.entries.map((planned) => planned.turnId);
    expect(new Set(turns.slice(0, 8)).size).toBe(1);
    expect(turns[0]).toMatch(/^trn_[0-9a-f]{32}$/);
    expect(turns[8]).toBe("run_notice_run_1");
    expect(new Set(turns.slice(9)).size).toBe(1);
    expect(turns[9]).not.toBe(turns[0]);
    // The same conversation mints the same turn ids, so a dry run shows what the apply writes.
    const again = convertConversation("chs_x", [message(1, "u1", userWithFile("spc_1"))]);
    expect(again.ok && again.entries[0]!.turnId).toBe(turns[0]!);
    expect(converted.lastEntryUpTo).toEqual([0, 7, 8, 9, 12]);
  });

  it("drops a summary the old reader ignored, and keeps the rest", () => {
    const onTool = convertConversation("chs_x", [
      message(1, "u1", { role: "user", parts: [{ type: "text", text: "a" }] }),
      message(2, "a1", assistantWithTools("spc_1")),
      // Offset 2 of a1's old projection is the first call's result.
      message(3, "a2", summarized({ messageId: "a1", offset: 1 })),
      message(4, "a3", summarized({ messageId: "a1", offset: 99 })),
      message(5, "a4", summarized({ messageId: "gone", offset: 0 })),
    ]);
    if (!onTool.ok) throw new Error("unconvertible");
    expect(onTool.droppedSummaries.map((dropped) => dropped.reason)).toEqual([
      "its anchor lands on a tool result",
      "its anchor offset is past the message's projection",
      "its kept history is not before it",
    ]);
    expect(
      onTool.entries.some(
        (planned) => planned.entry.kind === "step" && planned.entry.type === "compaction",
      ),
    ).toBe(false);
  });

  it("skips a retired data part, as the old replay did", () => {
    const converted = convertConversation("chs_x", [
      message(1, "u1", {
        role: "user",
        parts: [
          { type: "text", text: "Dans quel espace ?" },
          { type: "data-space-choice", data: { spaceIds: ["spc_a"] } },
        ],
      }),
      message(2, "a1", {
        role: "assistant",
        parts: [
          { type: "data-space-choice", data: {} },
          { type: "text", text: "Fait." },
        ],
      }),
    ]);
    if (!converted.ok) throw new Error(JSON.stringify(converted.problems));
    expect(converted.entries.map((planned) => planned.entry)).toEqual([
      expect.objectContaining({
        role: "user",
        parts: [{ type: "text", content: "Dans quel espace ?" }],
      }),
      expect.objectContaining({ role: "assistant", parts: [{ type: "text", content: "Fait." }] }),
    ]);
  });

  it("refuses a conversation with a part no writer has, or with no entry, naming the row", () => {
    const unknown = convertConversation("chs_x", [
      message(7, "a1", { role: "assistant", parts: [{ type: "source-url", url: "https://x" }] }),
    ]);
    expect(unknown).toEqual({
      ok: false,
      problems: [{ seq: 7, reason: 'assistant part 0 has the unknown type "source-url"' }],
    });
    const badFile = convertConversation("chs_x", [
      message(8, "u1", {
        role: "user",
        parts: [{ type: "file", url: "https://x", mediaType: "a/b" }],
      }),
    ]);
    expect(badFile.ok).toBe(false);
    const empty = convertConversation("chs_x", [
      message(9, "u1", { role: "user", parts: [{ type: "text", text: "" }] }),
    ]);
    expect(empty).toEqual({ ok: false, problems: [{ seq: 9, reason: "it yields no entry" }] });
  });
});

describe("0074 — conversations converted, run logs deleted", () => {
  let ctx: TestContext;
  const lines: string[] = [];
  const run = (apply: boolean, extra: { batchSize?: number; runLogsBatchSize?: number } = {}) =>
    runUnifiedTranscript({ apply, out: (line) => lines.push(line), ...extra });

  const entriesOf = async (sessionId: string): Promise<(TranscriptEntry & { turnId: string })[]> =>
    (
      await db
        .select({
          id: transcriptEntries.id,
          entry: transcriptEntries.entry,
          turnId: transcriptEntries.turnId,
        })
        .from(transcriptEntries)
        .where(eq(transcriptEntries.chatSessionId, sessionId))
        .orderBy(transcriptEntries.id)
    ).map((row) => ({ ...row.entry, id: String(row.id), turnId: row.turnId! }));

  const sessionRow = async (sessionId: string) =>
    (await db.select().from(chatSessions).where(eq(chatSessions.id, sessionId)))[0]!;

  /** A conversation of `contents`, its watermarks at the `answer`th and `read`th message (1-based). */
  async function seedConversation(
    contents: { messageId: string; content: ChatMessageContent }[],
    marks: { answer?: number; read?: number } = {},
  ): Promise<string> {
    const sessionId = `chs_${crypto.randomUUID()}`;
    await db.insert(chatSessions).values({ id: sessionId, orgId: ctx.orgId, userId: ctx.user.id });
    const seqs: number[] = [];
    for (const { messageId, content } of contents) {
      const [row] = await db
        .insert(chatMessages)
        .values({ sessionId, messageId, content })
        .returning({ seq: chatMessages.seq });
      seqs.push(row!.seq);
    }
    await db
      .update(chatSessions)
      .set({
        lastAnswerEntryId: marks.answer ? seqs[marks.answer - 1]! : null,
        lastReadEntryId: marks.read ? seqs[marks.read - 1]! : null,
      })
      .where(eq(chatSessions.id, sessionId));
    return sessionId;
  }

  const simple = (text: string) => [
    {
      messageId: `u_${text}`,
      content: { role: "user", parts: [{ type: "text", text }] } as ChatMessageContent,
    },
    {
      messageId: `a_${text}`,
      content: {
        role: "assistant",
        parts: [{ type: "step-start" }, { type: "text", text: `re ${text}` }],
      } as ChatMessageContent,
    },
  ];

  beforeEach(async () => {
    await truncateAll();
    lines.length = 0;
    ctx = await createTestContext({ orgSlug: "mig0074" });
  });

  it("converts a full conversation: entries, turns, watermarks, notice link, replay", async () => {
    await seedPackage({ id: "@mig0074/triage", orgId: ctx.orgId });
    const done = await seedRun({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      packageId: "@mig0074/triage",
    });
    const sessionId = await seedConversation(
      [
        { messageId: "u1", content: userWithFile(ctx.defaultSpaceId) },
        { messageId: "a1", content: assistantWithTools(ctx.defaultSpaceId) },
        { messageId: `run_notice_${done.id}`, content: notice(done.id) },
        { messageId: "u2", content: launch },
        { messageId: "a2", content: summarized({ messageId: "u2", offset: 0 }) },
      ],
      { answer: 5, read: 2 },
    );
    // Read past the answer: it stays past it.
    const readAhead = await seedConversation(simple("x"), { answer: 1, read: 2 });
    for (let i = 0; i < 3; i += 1) await seedRunLog({ runId: done.id, orgId: ctx.orgId });
    expect(await pending()).toBe(2 + 3);

    const result = await run(true, { runLogsBatchSize: 2 });
    expect(lines).toContain("0074: APPLIED — committed.");
    expect(result).toMatchObject({
      conversations: 2,
      entries: 13 + 2,
      unconvertible: [],
      runLogs: 3,
    });
    expect(await pending()).toBe(0);
    expect(await db.$count(runLogs)).toBe(0);
    // Not dropped: the next release does.
    expect(await db.$count(chatMessages)).toBe(7);

    const entries = await entriesOf(sessionId);
    expect(entries).toHaveLength(13);
    for (const { id: _id, turnId: _turn, ...body } of entries) {
      expect(transcriptEntryBodySchema.safeParse(body).success).toBe(true);
    }
    expect(entries[8]!.turnId).toBe(`run_notice_${done.id}`);
    expect(JSON.stringify(entries[8])).toContain(
      `](/o/${ctx.orgId}/s/${ctx.defaultSpaceId}/agents/@mig0074/triage/runs/${done.id})`,
    );
    const compaction = entries[11]!;
    expect(compaction).toMatchObject({
      type: "compaction",
      data: { kept_from_entry_id: entries[9]!.id },
    });

    const session = await sessionRow(sessionId);
    expect(session.lastAnswerEntryId).toBe(Number(entries[12]!.id));
    expect(session.lastReadEntryId).toBe(Number(entries[7]!.id));
    const ahead = await sessionRow(readAhead);
    const aheadEntries = await entriesOf(readAhead);
    // A user message alone has no answer entry of its own: the watermark names the user entry.
    expect(ahead.lastAnswerEntryId).toBe(Number(aheadEntries[0]!.id));
    expect(ahead.lastReadEntryId).toBe(Number(aheadEntries[1]!.id));

    // The chat's replay reads the converted history: the summary, then the launch on.
    const bodies = entries.map(({ turnId: _turn, ...entry }) => entry as TranscriptEntry);
    const checkpoint = resolveSummaryCheckpoint(bodies);
    expect(checkpoint).toEqual({ startIndex: 9, text: "Résumé", tokensBefore: 5000 });
    const options = {
      estimateTokens: () => 10,
      baseTokens: 0,
      userText: { fileDelivery: { image: false, pdf: false }, sent: new Map() },
    };
    const model = {
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-test",
    } as const;
    const replayed = buildConversationHistory(bodies, model, {
      ...options,
      checkpoint: { ...checkpoint!, summaryTokens: 10 },
    });
    expect(replayed.summary).toEqual({ text: "Résumé", tokensBefore: 5000 });
    expect(replayed.origins[0]).toBe(entries[9]!.id);
    const whole = buildConversationHistory(bodies, model, options);
    expect(whole.toolCallCount).toBe(4);
    expect(whole.toolResultCount).toBeGreaterThanOrEqual(3);
  });

  it("writes nothing on a dry run", async () => {
    const sessionId = await seedConversation(simple("a"), { answer: 2, read: 2 });
    const before = await sessionRow(sessionId);
    const r = await seedRun({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      packageId: (await seedPackage({ id: "@mig0074/x", orgId: ctx.orgId })).id,
    });
    await seedRunLog({ runId: r.id, orgId: ctx.orgId });
    const result = await run(false);
    expect(lines.at(-1)).toContain("DRY RUN");
    expect(result).toMatchObject({ conversations: 1, entries: 2, runLogs: 1 });
    expect(await db.$count(transcriptEntries)).toBe(0);
    expect(await db.$count(runLogs)).toBe(1);
    expect(await sessionRow(sessionId)).toEqual(before);
    expect(await pending()).toBe(2);
  });

  it("crosses batch boundaries, resumes an interrupted run, and writes nothing the second time", async () => {
    const ids = [];
    for (const text of ["a", "b", "c", "d", "e"]) ids.push(await seedConversation(simple(text)));
    // Interrupted after its first batch of 2 (committed).
    let batches = 0;
    await expect(
      runUnifiedTranscript({
        apply: true,
        batchSize: 2,
        out: (line) => {
          if (line.includes("conversations through") && ++batches === 1) throw new Error("killed");
        },
      }),
    ).rejects.toThrow("killed");
    expect(await pending()).toBe(3);
    const firstIds = toRows<{ id: number }>(
      await db.execute(sql`SELECT id FROM transcript_entries ORDER BY id`),
    ).map((row) => row.id);
    expect(firstIds).toHaveLength(4);

    const resumed = await run(true, { batchSize: 2 });
    expect(resumed.conversations).toBe(3);
    expect(await pending()).toBe(0);
    for (const id of ids) expect(await entriesOf(id)).toHaveLength(2);
    // Increasing ids in conversation order, the first batch's left as they were.
    const all = toRows<{ id: number; chat_session_id: string }>(
      await db.execute(
        sql`SELECT id::float8 AS id, chat_session_id FROM transcript_entries ORDER BY id`,
      ),
    );
    expect(all.slice(0, 4).map((row) => Number(row.id))).toEqual(firstIds.map(Number));

    lines.length = 0;
    const again = await run(true);
    expect(again).toMatchObject({ conversations: 0, entries: 0, runLogs: 0 });
    expect(await db.$count(transcriptEntries)).toBe(10);
  });

  it("leaves an unconvertible conversation pending and lists it, converting the others", async () => {
    const bad = await seedConversation([
      {
        messageId: "a1",
        content: {
          role: "assistant",
          parts: [{ type: "source-url", url: "https://x" }],
        } as ChatMessageContent,
      },
    ]);
    const good = await seedConversation(simple("ok"));
    const result = await run(true).catch((error: Error) => error);
    expect(result).toBeInstanceOf(Error);
    expect(lines.join("\n")).toContain(`${bad} seq`);
    expect(await entriesOf(bad)).toHaveLength(0);
    expect(await entriesOf(good)).toHaveLength(2);
    expect(await pending()).toBe(1);
  });
});
