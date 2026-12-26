// SPDX-License-Identifier: Apache-2.0

/**
 * Migration `0078`: every stored turn becomes a run of its author's assistant. A database holding
 * conversations of every shape `v1.0.0-beta.77` and `main` write is converted, cut half way,
 * converted again, then continued: the same entries, the same thread, the same spend, and the model
 * is sent what it was sent before.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { db, toRows } from "@appstrate/db/client";
import {
  chatSessions,
  files,
  llmUsage,
  organizationMembers,
  runs,
  spaces,
  storageDeletionJobs,
  transcriptEntries,
} from "@appstrate/db/schema";
import type { TranscriptEntry, TranscriptEntryBody } from "@appstrate/core/transcript";
import {
  buildTranscriptHistory,
  resolveSummaryCheckpoint,
} from "../../packages/runner-pi/src/transcript/history.ts";
import {
  runConversationsToRuns,
  type ConversationsToRunsResult,
} from "../migration/0078-chat-conversations-to-runs.ts";
import {
  assertNoPendingDataScripts,
  PENDING_DATA_SCRIPTS,
} from "../../apps/api/src/lib/boot-guards/pending-data-scripts.ts";
import { readConversation } from "../../apps/api/src/services/chat-messages/conversation.ts";
import {
  listServedEntries,
  NOTHING_WITHHELD,
} from "../../apps/api/src/services/state/transcript.ts";
import { truncateAll } from "../../apps/api/test/helpers/db.ts";
import {
  addOrgMember,
  createTestContext,
  createTestUser,
  type TestContext,
} from "../../apps/api/test/helpers/auth.ts";
import { ensurePersonalSpaceFor } from "../../apps/api/test/helpers/personal-space.ts";
import { seedPackage, seedRun } from "../../apps/api/test/helpers/seed.ts";

const SCRIPT = "scripts/migration/0078-chat-conversations-to-runs.ts";
const ENTRY = PENDING_DATA_SCRIPTS.find((entry) => entry.script === SCRIPT)!;
const AGENT = "@acme/triage";
const START = Date.UTC(2026, 11, 1, 8);

const hex = () => crypto.randomUUID().replaceAll("-", "");

const text = (role: "user" | "assistant", content: string): TranscriptEntryBody =>
  role === "user"
    ? { kind: "message", role, parts: [{ type: "text", content }] }
    : { kind: "message", role, parts: [{ type: "text", content }], model: "claude" };
const call = (id: string): TranscriptEntryBody => ({
  kind: "message",
  role: "assistant",
  // The order the model wrote the arguments in, which `jsonb` would not keep.
  parts: [{ type: "tool_call", id, name: "start_run", arguments: { scope: "@acme", agent: 1 } }],
  finish_reason: "tool_call",
});
const response = (id: string): TranscriptEntryBody => ({
  kind: "message",
  role: "tool",
  parts: [{ type: "tool_call_response", id, response: { content: [] }, is_error: false }],
});
const step = (type: string, data: Record<string, unknown> = {}): TranscriptEntryBody =>
  ({ kind: "step", type, level: "info", data }) as TranscriptEntryBody;
const end = (finish_reason: string, data: Record<string, unknown> = {}) =>
  step("turn_end", { finish_reason, model_id: "preset", model_label: "Sonnet", ...data });

let ctx: TestContext;
let clock: number;

async function conversation(over: Partial<typeof chatSessions.$inferInsert> = {}): Promise<string> {
  const id = `chs_${hex()}`;
  await db.insert(chatSessions).values({
    id,
    orgId: ctx.orgId,
    userId: ctx.user.id,
    spaceId: ctx.defaultSpaceId,
    ...over,
  });
  return id;
}

/** Store `entries` one second apart, as a turn of `chatSessionId` with no run. */
async function turn(
  chatSessionId: string,
  entries: readonly TranscriptEntryBody[],
  turnId = `trn_${hex()}`,
): Promise<{ turnId: string; ids: number[] }> {
  const rows = await db
    .insert(transcriptEntries)
    .values(
      entries.map((entry) => ({
        orgId: ctx.orgId,
        chatSessionId,
        turnId,
        kind: entry.kind,
        entry,
        createdAt: new Date((clock += 1000)),
      })),
    )
    .returning({ id: transcriptEntries.id });
  return { turnId, ids: rows.map((row) => row.id) };
}

async function spend(chatSessionId: string, costUsd: number): Promise<void> {
  await db.insert(llmUsage).values({
    source: "proxy",
    orgId: ctx.orgId,
    userId: ctx.user.id,
    chatSessionId,
    costUsd,
    requestId: crypto.randomUUID(),
  });
}

const stored = (chatSessionId: string) =>
  db
    .select()
    .from(transcriptEntries)
    .where(eq(transcriptEntries.chatSessionId, chatSessionId))
    .orderBy(asc(transcriptEntries.id));
const messagesOf = (chatSessionId: string) =>
  db
    .select()
    .from(runs)
    .where(eq(runs.messageSessionId, chatSessionId))
    .orderBy(asc(runs.startedAt), asc(runs.id));
const sessionOf = async (id: string) =>
  (await db.select().from(chatSessions).where(eq(chatSessions.id, id)))[0]!;
const runOf = async (id: string) => (await db.select().from(runs).where(eq(runs.id, id)))[0]!;

/** Every entry of every conversation, the exact bytes of its content included. */
const everyEntry = async () =>
  toRows<{ id: string; turnId: string; runId: string | null }>(
    await db.execute(sql`SELECT id::text, org_id, chat_session_id, kind, entry::text, created_at,
      turn_id AS "turnId", run_id AS "runId" FROM transcript_entries
      WHERE chat_session_id IS NOT NULL ORDER BY id`),
  );
const withoutRun = (rows: Awaited<ReturnType<typeof everyEntry>>) =>
  rows.map(({ turnId: _turn, runId: _run, ...row }) => row);

/** The thread as the API serves it, whole. */
const served = (chatSessionId: string) =>
  listServedEntries({ orgId: ctx.orgId }, { chatSessionId }, { limit: 1000 }, NOTHING_WITHHELD);

/** The messages a model is sent for `entries`, every one of them its own. */
function sent(entries: readonly TranscriptEntry[]) {
  const checkpoint = resolveSummaryCheckpoint(entries);
  const { history, origins, summary } = buildTranscriptHistory(
    entries,
    { api: "anthropic-messages", provider: "anthropic", model: "claude" },
    {
      estimateTokens: () => 1,
      baseTokens: 0,
      ...(checkpoint && { checkpoint: { ...checkpoint, summaryTokens: 1 } }),
      host: {
        byRunningModel: () => true,
        ownWords: ({ data }) => (data.run_notice ? JSON.stringify(data.run_notice) : undefined),
      },
    },
  );
  return {
    history: history.map(({ timestamp: _timestamp, ...message }) => message),
    origins,
    summary,
  };
}

/** Run the script; what it printed, and how it ended. */
async function convert(
  options: { apply?: boolean; deleteDeparted?: boolean } = {},
): Promise<{ result: ConversationsToRunsResult | null; error: string; printed: string }> {
  const lines: string[] = [];
  const out = (line: string) => void lines.push(line);
  try {
    const result = await runConversationsToRuns({ apply: true, ...options, out });
    return { result, error: "", printed: lines.join("\n") };
  } catch (error) {
    return { result: null, error: (error as Error).message, printed: lines.join("\n") };
  }
}

const pending = () => ENTRY.pending(db);

/** The state an exit leaves, or the one an exit older than the 30 days does. */
async function leave(userId: string, { orphaned }: { orphaned: boolean }): Promise<void> {
  await db.delete(organizationMembers).where(eq(organizationMembers.userId, userId));
  const space = and(eq(spaces.orgId, ctx.orgId), eq(spaces.ownerUserId, userId));
  if (orphaned) await db.update(spaces).set({ orphanedAt: new Date() }).where(space);
  else await db.delete(spaces).where(space);
}

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "acme" });
  await ensurePersonalSpaceFor(ctx.orgId, ctx.user.id);
  await seedPackage({ id: AGENT, orgId: ctx.orgId, homeSpaceId: ctx.defaultSpaceId });
  clock = START;
});

describe("0078 — each turn becomes a run of its author's assistant", () => {
  it("records what the turn was: its order, its dates, its end and its model", async () => {
    const id = await conversation();
    const ends: [TranscriptEntryBody[], string, string | null][] = [
      [[text("user", "a"), text("assistant", "b"), end("stop")], "success", null],
      [[text("user", "a"), text("assistant", "b"), end("cancelled")], "cancelled", null],
      [
        [
          text("user", "a"),
          step("error", { error_category: "rate_limited" }),
          end("error", { error_category: "rate_limited" }),
        ],
        "failed",
        "The model failed to answer this message.",
      ],
      [[text("user", "a"), step("deadline"), end("deadline")], "success", null],
      [
        [text("user", "a"), end("deadline", { error_category: "unknown" })],
        "failed",
        "The model failed to answer this message.",
      ],
      // One `0074` made of several former messages: the last one tells.
      [[text("user", "a"), end("error"), text("assistant", "b"), end("stop")], "success", null],
      // `0074` found no metadata to close it with, but the answer is whole.
      [[text("user", "a"), text("assistant", "b")], "success", null],
      // No answer; an answer cut on its call.
      [[text("user", "a")], "failed", "The platform stopped before this message ended."],
      [[text("user", "a"), call("c")], "failed", "The platform stopped before this message ended."],
    ];
    const turns: Awaited<ReturnType<typeof turn>>[] = [];
    for (const [entries] of ends) turns.push(await turn(id, entries));

    const { result, error } = await convert();

    expect(error).toBe("");
    expect(result).toMatchObject({ conversations: 1, messages: ends.length, assistants: 1 });
    const messages = await messagesOf(id);
    expect(messages.map((run) => [run.status, run.error])).toEqual(
      ends.map(([, status, reason]) => [status, reason]),
    );
    const [assistant] = await db
      .select({ packageId: spaces.assistantPackageId, spaceId: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerUserId, ctx.user.id));
    messages.forEach((run, at) => {
      expect(run).toMatchObject({
        packageId: assistant!.packageId,
        spaceId: assistant!.spaceId,
        userId: ctx.user.id,
        ofAssistant: true,
        runOrigin: "platform",
        previousRunId: messages[at - 1]?.id ?? null,
        conversationId: at === 0 ? null : messages[0]!.id,
        cost: null,
        chatEndOwed: false,
        duration: (ends[at]![0].length - 1) * 1000,
      });
      expect(run.sinkClosedAt).toEqual(run.completedAt);
    });
    expect(messages[0]!.startedAt).toEqual(new Date(START + 1000));
    expect(messages[0]).toMatchObject({ modelId: "preset", modelLabel: "Sonnet" });
    expect(messages[2]!.modelErrorCategory).toBe("rate_limited");
    expect(messages[8]!.modelId).toBeNull();
    const rows = await stored(id);
    messages.forEach((run, at) => {
      const own = rows.filter((row) => row.runId === run.id);
      expect(own.map((row) => row.id)).toEqual(turns[at]!.ids);
      expect(own.every((row) => row.turnId === run.id)).toBe(true);
    });
    expect((await sessionOf(id)).headRunId).toBe(messages.at(-1)!.id);
  });

  it("fails the turn that was in flight, even one that reads as whole", async () => {
    const id = await conversation();
    const { turnId } = await turn(id, [text("user", "a"), text("assistant", "Let me look")]);
    await db.update(chatSessions).set({ activeStreamId: turnId }).where(eq(chatSessions.id, id));

    const { printed } = await convert();

    expect((await messagesOf(id)).map((run) => run.status)).toEqual(["failed"]);
    expect(printed).toContain(`  ${id} ${turnId}`);
  });

  it("gives a launched run the message that made its call, and no other", async () => {
    const id = await conversation();
    const launch = async (callId: string | null, over: Partial<Parameters<typeof seedRun>[0]>) =>
      seedRun({
        packageId: AGENT,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        status: "success",
        originChatSessionId: id,
        originToolCallId: callId,
        ...over,
      });
    const first = await turn(id, [text("user", "a"), call("same"), response("same"), end("stop")]);
    const second = await turn(id, [
      text("user", "b"),
      call("same"),
      call("two"),
      response("same"),
      end("stop"),
    ]);
    // Several of one turn, one still running, and a model that used a call's id again.
    const early = await launch("same", { startedAt: new Date(START + 2500) });
    const late = await launch("same", { startedAt: new Date(START + 6500) });
    const running = await launch("two", { status: "running", chatEndOwed: true });
    const stepped = await launch(null, {});
    await turn(id, [
      step("reprompt", { reason: "runs_ended" }),
      step("run_launched", { runId: stepped.id }),
      // A run deleted since is named, and is no one's.
      step("run_launched", { runId: "run_deleted" }),
      end("stop"),
    ]);
    const orphan = await launch("unknown", {});
    const child = await launch(null, {
      originRunId: running.id,
      rootRunId: running.id,
      originChatSessionId: null,
    });

    const { error, printed } = await convert();

    expect(error).toBe("");
    const [one, two, three] = await messagesOf(id);
    const origins = [early, late, running, stepped, orphan, child];
    expect(
      await Promise.all(origins.map(async (run) => (await runOf(run.id)).originRunId)),
    ).toEqual([one!.id, two!.id, two!.id, three!.id, null, running.id]);
    expect(await runOf(running.id)).toMatchObject({ status: "running", chatEndOwed: true });
    expect(printed).toContain(`  ${orphan.id} (conversation ${id})`);
    expect([first.ids.length, second.ids.length]).toEqual([4, 5]);
  });

  it("gives a turn longer than a run's duration can tell the longest there is, and says so", async () => {
    const id = await conversation();
    const { turnId } = await turn(id, [text("user", "a")]);
    clock += 30 * 24 * 3600 * 1000;
    await turn(id, [end("stop")], turnId);
    const dry = await convert({ apply: false });
    expect(dry.printed).toContain("longer than a run can tell (24.8 days)");
    expect(dry.printed).toContain(`  ${id} ${turnId}`);
    expect((await convert()).error).toBe("");
    const [run] = await messagesOf(id);
    expect(run!.duration).toBe(2_147_483_647);
    expect(run!.completedAt!.getTime() - run!.startedAt!.getTime()).toBeGreaterThan(run!.duration!);
  });

  it("carries the choices to the conversation and to its last message", async () => {
    const pins = { "@acme/skill": { version: "1.0.0", status: "read" } } as never;
    const chosen = await conversation({
      skillStatus: pins,
      turnChoices: {
        modelId: "chosen",
        generation: { reasoning: "high" } as never,
        locale: "fr",
        inlineRunsUseChatModel: true,
        contextAllSpaces: true,
        viewAs: "member" as never,
      },
    });
    await turn(chosen, [text("user", "a"), end("stop")]);
    await turn(chosen, [text("user", "b"), end("stop")]);
    await turn(chosen, [step("reprompt", { reason: "runs_ended" }), end("stop")]);
    // beta.77 kept no choice: what the picker opened on was the last model used.
    const silent = await conversation();
    await turn(silent, [text("user", "a"), end("stop", { model_id: "older" })]);
    await turn(silent, [text("user", "b"), end("stop", { model_id: "newer" })]);
    await turn(silent, [text("user", "c")]);

    expect((await convert()).error).toBe("");

    expect(await sessionOf(chosen)).toMatchObject({
      modelId: "chosen",
      generation: { reasoning: "high" },
      skillStatus: pins,
    });
    const messages = await messagesOf(chosen);
    expect(messages.map((run) => run.messageChoices)).toEqual([
      null,
      null,
      { locale: "fr", inlineRunsUseChatModel: true, contextAllSpaces: true, pins } as never,
    ]);
    expect(messages.map((run) => run.platformCeiling)).toEqual([
      null,
      null,
      { permissions: null, spaceIds: null, chatSessionId: chosen, viewAs: "member" } as never,
    ]);
    expect(await sessionOf(silent)).toMatchObject({ modelId: "newer", generation: null });
  });
});

/** Conversations of every shape, of the deployed release and of `main`, each with some spend. */
async function everyShape(): Promise<string[]> {
  const ids = {
    plain: await conversation(),
    summarized: await conversation(),
    woken: await conversation(),
    restricted: await conversation({ restricted: true }),
    wordless: await conversation(),
    noticeAlone: await conversation(),
    empty: await conversation(),
  };
  await turn(ids.plain, [
    text("user", "a"),
    call("c"),
    response("c"),
    text("assistant", "b"),
    end("stop"),
  ]);
  await turn(ids.plain, [text("user", "never answered")]);

  const old = await turn(ids.summarized, [
    text("user", "old"),
    text("assistant", "older"),
    end("stop"),
  ]);
  await turn(ids.summarized, [
    text("user", "next"),
    step("compaction", {
      summary: "They said old things",
      kept_from_entry_id: String(old.ids[1]!),
      tokens_before: 100,
      tokens_after: 10,
    }),
    text("assistant", "done"),
    end("stop"),
  ]);

  await turn(ids.woken, [text("user", "launch"), call("w"), response("w"), end("stop")]);
  await turn(
    ids.woken,
    [text("assistant", "Run done"), step("turn_end", { finish_reason: "stop" })],
    "run_notice_run_a",
  );
  await turn(
    ids.woken,
    [step("turn_end", { run_notice: { run_id: "run_b" } })],
    "run_notice_run_b",
  );
  await turn(ids.woken, [
    step("reprompt", { reason: "runs_ended", text: "Both ended" }),
    text("assistant", "ok"),
    end("stop"),
  ]);

  await turn(ids.restricted, [text("user", "here"), end("cancelled")]);
  // What `0074` made of a message whose parts were all unreadable, then a step type kept from then.
  await turn(ids.wordless, [
    text("assistant", "alone"),
    step("warning", { message: "x" }),
    end("length"),
  ]);
  await turn(
    ids.noticeAlone,
    [step("turn_end", { run_notice: { run_id: "run_c" } })],
    "run_notice_run_c",
  );
  for (const id of Object.values(ids)) await spend(id, 0.5);
  return Object.values(ids);
}

describe("0078 — the conversation goes on as if nothing had happened", () => {
  it("keeps entries, thread, spend and what the model is sent", async () => {
    const ids = await everyShape();
    const entries = await everyEntry();
    const before = new Map(
      await Promise.all(ids.map(async (id) => [id, await served(id)] as const)),
    );
    const usage = await db.select().from(llmUsage).orderBy(asc(llmUsage.id));
    const sessions = await db.select().from(chatSessions).orderBy(asc(chatSessions.id));

    expect((await convert()).error).toBe("");

    expect(withoutRun(await everyEntry())).toEqual(withoutRun(entries));
    expect(await db.select().from(llmUsage).orderBy(asc(llmUsage.id))).toEqual(usage);
    const unchanged = (rows: typeof sessions) =>
      rows.map(({ headRunId: _head, modelId: _model, ...row }) => row);
    expect(unchanged(await db.select().from(chatSessions).orderBy(asc(chatSessions.id)))).toEqual(
      unchanged(sessions),
    );
    for (const id of ids) {
      const was = before.get(id)!;
      const now = await served(id);
      // Byte for byte, less the turn, which the entry's run is now.
      const bytes = (page: typeof now) =>
        JSON.stringify(page.map(({ turn_id: _turn, ...entry }) => entry));
      expect(bytes(now)).toBe(bytes(was));
      expect(sent(now)).toEqual(sent(was));
      // What its next message starts from: the notices of its runs too, as they were read before.
      const next = await readConversation({ orgId: ctx.orgId, sessionId: id });
      expect(next.complete).toBe(true);
      expect(sent(next.entries)).toEqual(sent(was));
    }
  });

  it("leaves the notices to the conversation, and a conversation of notices alone", async () => {
    await everyShape();
    expect((await convert()).error).toBe("");
    const alone = await db.select().from(transcriptEntries).where(isNull(transcriptEntries.runId));
    expect(alone.map((row) => row.turnId).toSorted()).toEqual([
      "run_notice_run_a",
      "run_notice_run_a",
      "run_notice_run_b",
      "run_notice_run_c",
    ]);
  });
});

describe("0078 — run twice, cut, refused", () => {
  it("writes nothing on a dry run, which says what --apply then does", async () => {
    await everyShape();
    const entries = await everyEntry();
    const dry = await convert({ apply: false });
    expect(dry.printed).toContain("0078: DRY RUN — nothing written.");
    expect(await everyEntry()).toEqual(entries);
    expect(await db.select().from(runs)).toEqual([]);
    expect(await db.select().from(spaces).where(isNotNull(spaces.assistantPackageId))).toEqual([]);

    const applied = await convert();
    expect(applied.result).toEqual(dry.result);
    expect(applied.printed).toContain("0078: APPLIED — committed.");
  });

  it("cut between two conversations, goes on with the rest and leaves the first as it was", async () => {
    const ids = (await everyShape()).toSorted();
    // The database refuses one conversation, as a full disk or a lost connection would.
    await db.execute(
      sql.raw(`CREATE FUNCTION refuse_0078() RETURNS trigger AS $$ BEGIN
      RAISE EXCEPTION 'no space left'; END $$ LANGUAGE plpgsql`),
    );
    await db.execute(
      sql.raw(`CREATE TRIGGER refuse_0078 BEFORE UPDATE ON chat_sessions
      FOR EACH ROW WHEN (NEW.head_run_id IS NOT NULL AND NEW.id > '${ids[2]!}')
      EXECUTE FUNCTION refuse_0078()`),
    );
    let cut;
    try {
      cut = await convert();
    } finally {
      await db.execute(sql`DROP TRIGGER refuse_0078 ON chat_sessions`);
      await db.execute(sql`DROP FUNCTION refuse_0078`);
    }
    expect(cut.error).toMatch(
      /^conversation chs_\w+ could not be converted: no space left\. It is as it was/,
    );
    expect(await pending()).toBeGreaterThan(0);
    const first = await db.select().from(runs).orderBy(asc(runs.id));
    expect(first.length).toBeGreaterThan(0);
    // None half converted: every entry with a run belongs to a conversation that has its last one.
    const half = toRows(
      await db.execute(sql`SELECT 1 FROM transcript_entries t JOIN chat_sessions s ON s.id = t.chat_session_id
        WHERE t.run_id IS NOT NULL AND s.head_run_id IS NULL`),
    );
    expect(half).toEqual([]);

    expect((await convert()).error).toBe("");
    expect(await pending()).toBe(0);
    const all = await db.select().from(runs).orderBy(asc(runs.id));
    expect(all.filter((run) => first.some((earlier) => earlier.id === run.id))).toEqual(first);

    const again = await convert();
    expect(again.result).toEqual({
      conversations: 0,
      messages: 0,
      entries: 0,
      assistants: 0,
      departed: 0,
    });
    expect(await db.select().from(runs).orderBy(asc(runs.id))).toEqual(all);
  });

  it("continues the converted messages with the turns stored since by the former release", async () => {
    const id = await conversation();
    await turn(id, [text("user", "a"), call("c"), response("c"), end("stop")]);
    const launched = await seedRun({
      packageId: AGENT,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      status: "success",
      originChatSessionId: id,
      originToolCallId: "c",
    });
    await convert();
    const [first] = await messagesOf(id);
    await turn(id, [text("user", "b"), end("stop")]);
    expect(await pending()).toBe(1);
    const { error, printed } = await convert();
    expect(error).toBe("");
    expect(printed).not.toContain(launched.id);
    expect((await runOf(launched.id)).originRunId).toBe(first!.id);
    const [, second] = await messagesOf(id);
    expect(second).toMatchObject({ previousRunId: first!.id, conversationId: first!.id });
    expect((await sessionOf(id)).headRunId).toBe(second!.id);
  });

  it("fails, naming the conversation, when its next message would not read all of it", async () => {
    const id = await conversation();
    await turn(id, [text("user", "a"), end("stop")]);
    await turn(id, [text("user", "b"), end("stop")]);
    await db.execute(
      sql.raw(`CREATE FUNCTION unlink_0078() RETURNS trigger AS $$ BEGIN
      NEW.previous_run_id := NULL; RETURN NEW; END $$ LANGUAGE plpgsql`),
    );
    await db.execute(
      sql.raw(`CREATE TRIGGER unlink_0078 BEFORE INSERT ON runs
      FOR EACH ROW EXECUTE FUNCTION unlink_0078()`),
    );
    try {
      const { error, printed } = await convert();
      expect(error).toContain("the 1 listed above would not start from their whole history");
      expect(printed).toContain(`${id}: its next message would not read 2 of its 4 entries`);
    } finally {
      await db.execute(sql`DROP TRIGGER unlink_0078 ON runs`);
      await db.execute(sql`DROP FUNCTION unlink_0078`);
    }
  });

  it("refuses to start, dry run included, on what no release wrote", async () => {
    const id = await conversation();
    await turn(id, [text("user", "a"), end("stop")]);
    await turn(id, [text("user", "a")], "turn_1");
    await turn(id, [text("user", "a")], "trn_short");
    const kind = await turn(id, [step("invented")]);
    const reason = await turn(id, [text("user", "a"), end("invented")]);
    const model = await turn(id, [text("user", "a"), end("stop", { model_id: 5 })]);
    const entries = await everyEntry();
    for (const apply of [false, true]) {
      const { error, printed } = await convert({ apply });
      expect(error).toContain("nothing was written");
      expect(printed).toContain(`${id}: turn id 'turn_1'`);
      expect(printed).toContain(`${id}: turn id 'trn_short'`);
      expect(printed).toContain(`${id}: turn ${kind.turnId}: an entry of kind 'invented'`);
      expect(printed).toContain(`${id}: turn ${reason.turnId}: it ended on 'invented'`);
      expect(printed).toContain(`${id}: turn ${model.turnId}: its model_id is no text`);
    }
    expect(await everyEntry()).toEqual(entries);
    expect(await db.select().from(runs)).toEqual([]);
  });
});

describe("0078 — an author who is gone", () => {
  async function theirConversation(options: { orphaned: boolean }) {
    const author = await createTestUser();
    await addOrgMember(ctx.orgId, author.id, "member");
    await ensurePersonalSpaceFor(ctx.orgId, author.id);
    const id = await conversation({
      userId: author.id,
      createdAt: new Date(START),
      updatedAt: new Date(START),
    });
    await turn(id, [text("user", "a"), end("stop")]);
    await leave(author.id, options);
    return { author, id };
  }

  it("is converted without an assistant while their space waits for them", async () => {
    const { id } = await theirConversation({ orphaned: true });
    const { error, result } = await convert();
    expect(error).toBe("");
    expect(result).toMatchObject({ conversations: 1, assistants: 0, departed: 0 });
    expect(await messagesOf(id)).toMatchObject([{ packageId: null, ofAssistant: true }]);
  });

  it("is reported, left unread and never stops a boot, whether they come back or not", async () => {
    await turn(await conversation(), [text("user", "a"), end("stop")]);
    const { author, id } = await theirConversation({ orphaned: false });
    const { error, result, printed } = await convert();
    expect(error).toBe("");
    expect(result).toMatchObject({ conversations: 1, departed: 1 });
    expect(printed).toContain(`  ${id} (organization ${ctx.orgId}, user ${author.id})`);
    expect(await messagesOf(id)).toEqual([]);
    expect(await pending()).toBe(0);

    await addOrgMember(ctx.orgId, author.id, "member");
    await ensurePersonalSpaceFor(ctx.orgId, author.id);
    expect(await pending()).toBe(0);
    // The operator may still convert it for them.
    const again = await convert();
    expect(again.result).toMatchObject({ conversations: 1, departed: 0 });
    expect(again.printed).toContain("which no boot waits for: 1");
    expect(await messagesOf(id)).toHaveLength(1);
  });

  it("is waited for by the boot when they came back before the conversion", async () => {
    const { author, id } = await theirConversation({ orphaned: false });
    await addOrgMember(ctx.orgId, author.id, "member");
    await ensurePersonalSpaceFor(ctx.orgId, author.id);
    const { result, printed } = await convert({ apply: false });
    expect(result).toMatchObject({ conversations: 1, departed: 0 });
    expect(printed).not.toContain("no boot waits for");
    expect(await pending()).toBe(1);
    await convert();
    expect(await messagesOf(id)).toHaveLength(1);
    expect(await pending()).toBe(0);
  });

  it("is deleted with their files on --delete-departed, and no one else's", async () => {
    const mine = await conversation();
    await turn(mine, [text("user", "a"), end("stop")]);
    const { author, id } = await theirConversation({ orphaned: false });
    for (const chatSessionId of [mine, id]) {
      await spend(chatSessionId, 1);
      await db.insert(files).values({
        id: `file_${chatSessionId}`,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: author.id,
        chatSessionId,
        purpose: "user_upload",
        storageKey: `files/${chatSessionId}`,
        name: "a.txt",
        mime: "text/plain",
        size: 1,
        sha256: "0".repeat(64),
      });
    }
    const dry = await convert({ apply: false, deleteDeparted: true });
    expect(dry.printed).toContain("deleted with their files by --delete-departed: 1");
    expect((await convert({ deleteDeparted: true })).error).toBe("");

    expect((await db.select().from(chatSessions)).map((row) => row.id)).toEqual([mine]);
    expect((await db.select().from(files)).map((row) => row.chatSessionId)).toEqual([mine]);
    expect((await db.select().from(storageDeletionJobs)).map((row) => row.storageKey)).toEqual([
      expect.stringContaining(id),
    ]);
    // The spend outlives the conversation, as it does any other deleted one.
    expect(await db.select().from(llmUsage)).toHaveLength(2);
  });
});

describe("the boot refusal", () => {
  it("names the script while a conversation is left, and lets an empty instance boot", async () => {
    const boot = () => assertNoPendingDataScripts(null, [ENTRY]);
    expect(await boot()).toBeUndefined();
    const id = await conversation();
    await turn(id, [step("turn_end", { run_notice: {} })], "run_notice_run_a");
    expect(await boot()).toBeUndefined();
    await turn(id, [text("user", "a")]);
    expect(boot()).rejects.toThrow(`${SCRIPT} (after drizzle 0151): 1 pending`);
    await convert();
    expect(await boot()).toBeUndefined();
  });
});
