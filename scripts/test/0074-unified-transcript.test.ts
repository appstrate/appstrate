// SPDX-License-Identifier: Apache-2.0

/**
 * Migration `0074`: every conversation stored as `chat_messages` becomes the transcript entries
 * the chat writes now, its read watermarks become entry ids; the run log rows are left alone.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  chatMessages,
  chatSessions,
  runLogs,
  transcriptEntries,
  type ChatMessageContent,
} from "@appstrate/db/schema";
import {
  TRANSCRIPT_PART_BYTE_LIMIT,
  transcriptEntryBodySchema,
  type TranscriptEntry,
} from "@appstrate/core/transcript";
import { AGENT_PROMPT_PART_TYPE } from "@appstrate/core/chat-message";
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
const retired = { type: "data-space-choice", data: { spaceIds: ["spc_a"] } };

/** A resumed integration, typed text, an attachment, and a retired data part the old replay skipped. */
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
    retired,
  ],
  metadata: {
    appstrate: { resume: { packageId: "@acme/gmail", name: "Gmail", icon: "lucide:mail" } },
  },
});

/** Three steps: every tool part state the chat stored. */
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
      output: { content: [{ type: "text", text: "run_launched1" }] },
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
    retired,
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

const text = (role: string, value: string): ChatMessageContent => ({
  role,
  parts: [{ type: "text", text: value }],
});

const m = (seq: number, messageId: string, content: ChatMessageContent): StoredChatMessage => ({
  seq,
  messageId,
  content,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)),
});

/** The conversation both suites convert, by message id. */
const conversation = (spaceId: string, noticeId: string) => [
  { messageId: "u1", content: userWithFile(spaceId) },
  { messageId: "a1", content: assistantWithTools(spaceId) },
  { messageId: noticeId, content: notice(noticeId.slice("run_notice_".length)) },
  { messageId: "u2", content: launch },
  { messageId: "a2", content: summarized({ messageId: "u2", offset: 0 }) },
];

describe("convertConversation (0074)", () => {
  it("maps every part kind, skips retired data parts, groups turns and anchors the summary", () => {
    const converted = convertConversation(
      "chs_x",
      conversation("spc_1", "run_notice_run_1").map(({ messageId, content }, i) =>
        m(i + 1, messageId, content),
      ),
    );
    if (!converted.ok) throw new Error(JSON.stringify(converted.problems));
    const bodies = converted.entries.map((planned) => planned.entry);
    for (const body of bodies) expect(transcriptEntryBodySchema.safeParse(body).success).toBe(true);
    const call = (id: string, name: string, args: unknown) => ({
      type: "tool_call",
      id,
      name,
      arguments: args,
    });
    const response = (id: string, value: unknown, extra = {}) => ({
      kind: "message",
      role: "tool",
      parts: [{ type: "tool_call_response", id, response: value, ...extra }],
    });
    expect(bodies).toEqual([
      {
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
      },
      {
        kind: "message",
        role: "assistant",
        parts: [
          { type: "reasoning", content: "Je réfléchis" },
          { type: "text", content: "Je lance" },
          { ...call("c1", "run_and_wait", { agent: "@acme/triage" }), lookup: true },
        ],
        finish_reason: "tool_call",
      },
      response(
        "c1",
        { content: [{ type: "text", text: "run_launched1" }] },
        { is_error: false, duration_ms: 13, acted_space_ids: ["spc_1"] },
      ),
      {
        kind: "message",
        role: "assistant",
        parts: [
          call("c2", "search", { q: "x" }),
          call("c3", "delete_agent", {}),
          call("c4", "list_files", {}),
        ],
        finish_reason: "tool_call",
      },
      // The pending call (c4) has no response.
      response("c2", "boom", { is_error: true }),
      response("c3", "non", { is_error: true }),
      {
        kind: "message",
        role: "assistant",
        parts: [{ type: "text", content: "Fini" }],
        finish_reason: "stop",
      },
      {
        kind: "step",
        type: "turn_end",
        level: "info",
        data: {
          finish_reason: "tool_call",
          model_id: "preset_1",
          model_label: "Claude",
          connection_label: "Perso",
          step_count: 3,
          tool_step_budget: 19,
          tool_step_budget_reached: false,
          context: { tokens: 100, window: 1000, compact_at: 800 },
        },
      },
      expect.objectContaining({ role: "assistant", finish_reason: "stop" }),
      {
        kind: "message",
        role: "user",
        parts: [
          { type: "agent_launch", name: "triage", title: "Trier", instructions: "Trie mes mails" },
          { type: "text", content: "Trie mes mails" },
        ],
      },
      expect.objectContaining({ role: "assistant", parts: [{ type: "text", content: "Partiel" }] }),
      {
        kind: "step",
        type: "compaction",
        level: "info",
        data: { summary: "Résumé", tokens_before: 5000, kept_from_entry_id: "" },
      },
      {
        kind: "step",
        type: "turn_end",
        level: "info",
        data: {
          finish_reason: "error",
          step_count: 1,
          tool_step_budget: 19,
          tool_step_budget_reached: false,
          error_category: "rate_limited",
          error_retryable: true,
          request_id: "req_1",
        },
      },
    ]);
    expect(converted.entries[11]!.keptFrom).toBe(9);
    expect(converted.lastEntryUpTo).toEqual([0, 7, 8, 9, 12]);

    const turns = converted.entries.map((planned) => planned.turnId);
    expect(new Set(turns.slice(0, 8)).size).toBe(1);
    expect(turns[0]).toMatch(/^trn_[0-9a-f]{32}$/);
    expect(turns[8]).toBe("run_notice_run_1");
    expect(new Set(turns.slice(9)).size).toBe(1);
    expect(turns[9]).not.toBe(turns[0]);
    // The same conversation mints the same turn ids, so a dry run shows what the apply writes.
    const again = convertConversation("chs_x", [m(1, "u1", userWithFile("spc_1"))]);
    expect(again.ok && again.entries[0]!.turnId).toBe(turns[0]!);
  });

  it("drops a summary the old reader ignored, and keeps the rest", () => {
    const converted = convertConversation("chs_x", [
      m(1, "u1", text("user", "a")),
      m(2, "a1", assistantWithTools("spc_1")),
      // Offset 1 of a1's old projection is the first call's result.
      m(3, "a2", summarized({ messageId: "a1", offset: 1 })),
      m(4, "a3", summarized({ messageId: "a1", offset: 99 })),
      m(5, "a4", summarized({ messageId: "gone", offset: 0 })),
    ]);
    if (!converted.ok) throw new Error("unconvertible");
    expect(converted.droppedSummaries).toEqual([
      { seq: 3, reason: "its anchor lands on a tool result" },
      { seq: 4, reason: "its anchor offset is past the message's projection" },
      { seq: 5, reason: "its kept history is not before it" },
    ]);
    expect(
      converted.entries.some(({ entry }) => "type" in entry && entry.type === "compaction"),
    ).toBe(false);
  });

  it("ranks a summary's offset among the replayed steps, past a reasoning-only one", () => {
    const thought: ChatMessageContent = {
      role: "assistant",
      parts: [
        { type: "step-start" },
        { type: "reasoning", text: "Je réfléchis" },
        { type: "step-start" },
        { type: "text", text: "B" },
      ],
    };
    const converted = convertConversation("chs_x", [
      m(1, "u1", text("user", "a")),
      m(2, "a1", thought),
      m(3, "a2", summarized({ messageId: "a1", offset: 0 })),
      m(4, "a3", summarized({ messageId: "a1", offset: 1 })),
    ]);
    if (!converted.ok) throw new Error(JSON.stringify(converted.problems));
    // Entry 1 is the reasoning-only step: the old projection replayed no reasoning.
    expect(converted.entries[1]!.entry).toMatchObject({
      parts: [{ type: "reasoning", content: "Je réfléchis" }],
    });
    expect(converted.entries[2]!.entry).toMatchObject({ parts: [{ type: "text", content: "B" }] });
    const compactions = converted.entries.filter(
      ({ entry }) => "type" in entry && entry.type === "compaction",
    );
    expect(compactions.map((planned) => planned.keptFrom)).toEqual([2]);
    expect(converted.droppedSummaries).toEqual([
      { seq: 4, reason: "its anchor offset is past the message's projection" },
    ]);
  });

  it("refuses a file part without an attachment URI, naming the row", () => {
    const content = {
      role: "user",
      parts: [{ type: "file", url: "https://x", mediaType: "a/b" }],
    } as ChatMessageContent;
    expect(convertConversation("chs_x", [m(7, "x", content)])).toEqual({
      ok: false,
      problems: [{ seq: 7, reason: "entry 0 is not a stored entry (parts.0.uri)" }],
    });
  });

  it("drops what the live chat would not write, and counts it", () => {
    const converted = convertConversation("chs_x", [
      m(1, "u1", {
        role: "user",
        parts: [
          { type: "text", text: "Salut" },
          { type: "source-url", url: "https://x" },
          "not an object",
          { type: AGENT_PROMPT_PART_TYPE, data: { nope: true } },
        ],
      } as unknown as ChatMessageContent),
      m(2, "a1", {
        role: "assistant",
        parts: [
          { type: "source-url", url: "https://x" },
          { type: "text", text: "Oui" },
        ],
      }),
      m(3, "s1", { role: "system", parts: [{ type: "text", text: "x" }] }),
    ]);
    if (!converted.ok) throw new Error(JSON.stringify(converted.problems));
    expect(converted.droppedParts).toBe(5);
    expect(converted.entries.map((planned) => planned.entry)).toMatchObject([
      { role: "user", parts: [{ type: "text", content: "Salut" }] },
      { role: "assistant", parts: [{ type: "text", content: "Oui" }] },
    ]);
  });

  it("refuses a conversation whose every part is dropped, instead of converting it to nothing", () => {
    const converted = convertConversation("chs_x", [
      m(4, "u1", { role: "user", parts: [{ type: "source-url", url: "https://example.test" }] }),
    ]);
    expect(converted).toMatchObject({ ok: false, problems: [{ seq: 4 }] });
  });

  it("converts a conversation of empty messages to nothing", () => {
    expect(convertConversation("chs_x", [m(7, "x", text("user", ""))])).toMatchObject({
      ok: true,
      entries: [],
      lastEntryUpTo: [-1],
      emptyMessages: 1,
    });
  });

  it("counts the parts the transcript's part limit bounds", () => {
    const big = "x".repeat(TRANSCRIPT_PART_BYTE_LIMIT + 10);
    const converted = convertConversation("chs_x", [
      m(1, "u1", text("user", "a")),
      m(2, "a1", {
        role: "assistant",
        parts: [
          { type: "text", text: big },
          {
            type: "tool-search",
            toolCallId: "c1",
            state: "output-available",
            input: {},
            output: { blob: big },
          },
        ],
      }),
    ]);
    if (!converted.ok) throw new Error(JSON.stringify(converted.problems));
    expect(converted.truncatedParts).toBe(2);
  });

  it("writes the turn's real finish reason on its last assistant entry", () => {
    const ended = (reason: string): ChatMessageContent => ({
      role: "assistant",
      parts: [
        { type: "step-start" },
        { type: "text", text: "A" },
        { type: "step-start" },
        { type: "text", text: "B" },
      ],
      metadata: {
        appstrate: { turn: { finishReason: reason, maxSteps: 30, maxStepsReached: false } },
      },
    });
    const finishes = (reason: string) => {
      const converted = convertConversation("chs_x", [m(1, "a1", ended(reason))]);
      if (!converted.ok) throw new Error(JSON.stringify(converted.problems));
      return converted.entries.flatMap(({ entry }) =>
        entry.kind === "message" && entry.role === "assistant" ? [entry.finish_reason] : [],
      );
    };
    expect(finishes("error")).toEqual(["stop", "error"]);
    expect(finishes("length")).toEqual(["stop", "length"]);
    expect(finishes("stop")).toEqual(["stop", "stop"]);
  });

  it("maps the old total step cap to the tool budget, which is one less", () => {
    const budgetOf = (turn: Record<string, unknown>) => {
      const converted = convertConversation("chs_x", [
        m(1, "a1", {
          role: "assistant",
          parts: [{ type: "text", text: "A" }],
          metadata: { appstrate: { turn: { maxStepsReached: false, ...turn } } },
        }),
      ]);
      if (!converted.ok) throw new Error(JSON.stringify(converted.problems));
      const end = converted.entries.at(-1)!.entry;
      return end.kind === "step" ? end.data["tool_step_budget"] : undefined;
    };
    expect(budgetOf({ maxSteps: 30 })).toBe(29);
    expect(budgetOf({ maxSteps: 30, toolStepBudget: 29 })).toBe(29);
    expect(budgetOf({ maxSteps: 20, toolStepBudget: 15 })).toBe(15);
  });
});

describe("0074 — conversations converted, run logs kept", () => {
  let ctx: TestContext;
  const lines: string[] = [];
  const run = (apply: boolean, extra: { batchSize?: number } = {}) =>
    runUnifiedTranscript({ apply, out: (line) => lines.push(line), ...extra });

  const entriesOf = async (sessionId: string) =>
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
    ).map((row) => ({ ...row.entry, id: String(row.id), turnId: row.turnId }));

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

  const simple = (value: string) => [
    { messageId: `u_${value}`, content: text("user", value) },
    { messageId: `a_${value}`, content: text("assistant", `re ${value}`) },
  ];

  beforeEach(async () => {
    await truncateAll();
    lines.length = 0;
    ctx = await createTestContext({ orgSlug: "mig0074" });
  });

  it("dry runs, then converts: entries, turns, watermarks, notice link, replay", async () => {
    await seedPackage({ id: "@mig0074/triage", orgId: ctx.orgId });
    const done = await seedRun({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      packageId: "@mig0074/triage",
    });
    const sessionId = await seedConversation(
      conversation(ctx.defaultSpaceId, `run_notice_${done.id}`),
      { answer: 5, read: 2 },
    );
    // Read past the answer: it stays past it.
    const readAhead = await seedConversation(simple("x"), { answer: 1, read: 2 });
    for (let i = 0; i < 3; i += 1) await seedRunLog({ runId: done.id, orgId: ctx.orgId });
    const before = await sessionRow(sessionId);
    expect(await pending()).toBe(2);

    // The dry run counts what the apply writes, and writes nothing.
    const counts = { conversations: 2, entries: 13 + 2, unconvertible: [] };
    expect(await run(false)).toMatchObject(counts);
    expect(lines.at(-1)).toContain("DRY RUN");
    expect(await db.$count(transcriptEntries)).toBe(0);
    expect(await db.$count(runLogs)).toBe(3);
    expect(await sessionRow(sessionId)).toEqual(before);

    expect(await run(true)).toMatchObject(counts);
    expect(lines).toContain("0074: APPLIED — committed.");
    expect(await pending()).toBe(0);
    // Neither is dropped nor deleted: the next release does.
    expect(await db.$count(runLogs)).toBe(3);
    expect(await db.$count(chatMessages)).toBe(7);

    const entries = await entriesOf(sessionId);
    expect(entries).toHaveLength(13);
    expect(entries[8]!.turnId).toBe(`run_notice_${done.id}`);
    expect(JSON.stringify(entries[8])).toContain(
      `](/o/${ctx.orgId}/s/${ctx.defaultSpaceId}/agents/@mig0074/triage/runs/${done.id})`,
    );
    expect(entries[11]).toMatchObject({
      type: "compaction",
      data: { kept_from_entry_id: entries[9]!.id },
    });
    const session = await sessionRow(sessionId);
    expect(session.lastAnswerEntryId).toBe(Number(entries[12]!.id));
    expect(session.lastReadEntryId).toBe(Number(entries[7]!.id));
    // A user message alone has no answer entry of its own: the watermark names the user entry.
    const aheadEntries = await entriesOf(readAhead);
    expect(await sessionRow(readAhead)).toMatchObject({
      lastAnswerEntryId: Number(aheadEntries[0]!.id),
      lastReadEntryId: Number(aheadEntries[1]!.id),
    });

    // The chat's replay reads the converted history: the summary, then the launch on.
    const bodies = entries.map(({ turnId: _turn, ...entry }) => entry as TranscriptEntry);
    const checkpoint = resolveSummaryCheckpoint(bodies);
    expect(checkpoint).toEqual({ startIndex: 9, text: "Résumé", tokensBefore: 5000 });
    const options = {
      estimateTokens: () => 10,
      baseTokens: 0,
      userText: { fileDelivery: { image: false, pdf: false }, sent: new Map() },
    };
    const model = { api: "anthropic-messages", provider: "anthropic", model: "claude-test" };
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

  it("crosses batch boundaries, resumes an interrupted run, and writes nothing the second time", async () => {
    const ids = [];
    for (const value of ["a", "b", "c", "d", "e"]) ids.push(await seedConversation(simple(value)));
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
    const entryIds = async () =>
      (
        await db
          .select({ id: transcriptEntries.id })
          .from(transcriptEntries)
          .orderBy(transcriptEntries.id)
      ).map((row) => row.id);
    const firstIds = await entryIds();
    expect(firstIds).toHaveLength(4);

    expect((await run(true, { batchSize: 2 })).conversations).toBe(3);
    expect(await pending()).toBe(0);
    for (const id of ids) expect(await entriesOf(id)).toHaveLength(2);
    // Increasing ids in conversation order, the first batch's left as they were.
    expect((await entryIds()).slice(0, 4)).toEqual(firstIds);

    expect(await run(true)).toMatchObject({ conversations: 0, entries: 0 });
    expect(await db.$count(transcriptEntries)).toBe(10);
  });

  it("points a watermark naming no stored message at the last entry before it", async () => {
    const sessionId = await seedConversation([...simple("a"), ...simple("b")]);
    const seqs = (
      await db
        .select({ seq: chatMessages.seq })
        .from(chatMessages)
        .where(eq(chatMessages.sessionId, sessionId))
        .orderBy(chatMessages.seq)
    ).map((row) => row.seq);
    // The answer's message was deleted after the watermark named it; the read one precedes them all.
    await db
      .delete(chatMessages)
      .where(and(eq(chatMessages.sessionId, sessionId), eq(chatMessages.messageId, "a_a")));
    await db
      .update(chatSessions)
      .set({ lastAnswerEntryId: seqs[1]!, lastReadEntryId: seqs[0]! - 1 })
      .where(eq(chatSessions.id, sessionId));

    await run(true);
    const entries = await entriesOf(sessionId);
    expect(entries).toHaveLength(3);
    expect(await sessionRow(sessionId)).toMatchObject({
      lastAnswerEntryId: Number(entries[0]!.id),
      lastReadEntryId: null,
    });
  });

  it("leaves an unconvertible conversation pending and lists it, converting the others", async () => {
    const bad = await seedConversation([
      {
        messageId: "u1",
        content: {
          role: "user",
          parts: [{ type: "file", url: "https://x", mediaType: "a/b" }],
        } as ChatMessageContent,
      },
    ]);
    const good = await seedConversation(simple("ok"));
    expect(await run(true).catch((error: Error) => error)).toBeInstanceOf(Error);
    expect(lines.join("\n")).toContain(`${bad} seq`);
    expect(await entriesOf(bad)).toHaveLength(0);
    expect(await entriesOf(good)).toHaveLength(2);
    expect(await pending()).toBe(1);
  });
  it("keeps each message's date on its entries", async () => {
    const sessionId = await seedConversation(simple("d"));
    const dates = [new Date("2026-01-02T03:04:05Z"), new Date("2026-01-02T03:04:09Z")];
    const rows = await db
      .select({ seq: chatMessages.seq })
      .from(chatMessages)
      .where(eq(chatMessages.sessionId, sessionId))
      .orderBy(chatMessages.seq);
    for (const [i, row] of rows.entries()) {
      await db
        .update(chatMessages)
        .set({ createdAt: dates[i]! })
        .where(eq(chatMessages.seq, row.seq));
    }
    await run(true);
    const stored = await db
      .select({ createdAt: transcriptEntries.createdAt })
      .from(transcriptEntries)
      .where(eq(transcriptEntries.chatSessionId, sessionId))
      .orderBy(transcriptEntries.id);
    expect(stored.map((row) => row.createdAt)).toEqual(dates);
  });

  it("reports the truncated and dropped parts, and clears a conversation that yields nothing", async () => {
    const big = "x".repeat(TRANSCRIPT_PART_BYTE_LIMIT + 10);
    const lossy = await seedConversation([
      { messageId: "u1", content: text("user", "a") },
      {
        messageId: "a1",
        content: {
          role: "assistant",
          parts: [{ type: "source-url" }, { type: "text", text: big }],
        } as unknown as ChatMessageContent,
      },
    ]);
    const empty = await seedConversation([{ messageId: "u2", content: text("user", "") }], {
      answer: 1,
      read: 1,
    });
    expect(await pending()).toBe(2);
    expect(await run(false)).toMatchObject({ truncatedParts: 1, droppedParts: 1 });

    const result = await run(true);
    expect(result).toMatchObject({
      conversations: 2,
      truncatedParts: 1,
      droppedParts: 1,
      emptyConversations: 1,
      affected: [{ sessionId: lossy, truncatedParts: 1, droppedParts: 1 }],
    });
    expect(lines.join("\n")).toContain(`${lossy}: 1 truncated, 1 dropped`);
    expect(await pending()).toBe(0);
    expect(await entriesOf(empty)).toHaveLength(0);
    expect(await sessionRow(empty)).toMatchObject({
      lastAnswerEntryId: null,
      lastReadEntryId: null,
    });
    expect(await db.$count(chatMessages, eq(chatMessages.sessionId, empty))).toBe(0);
  });
});
