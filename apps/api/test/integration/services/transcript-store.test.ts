// SPDX-License-Identifier: Apache-2.0

/**
 * The transcript store (`services/state/transcript.ts`): appends keep their order and are read
 * back page by page within the caller's organization, and an entry over the byte limit is
 * bounded, never dropped.
 */

import { describe, it, expect, beforeEach, spyOn } from "bun:test";
import { db } from "@appstrate/db/client";
import { chatSessions } from "@appstrate/db/schema";
import { transcriptStep } from "@appstrate/afps-runtime/events";
import { AGENT_MESSAGE_MAX_BYTES } from "@appstrate/core/agent-message";
import { TRANSCRIPT_ENTRY_BYTE_LIMIT, type TranscriptEntryBody } from "@appstrate/core/transcript";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { said, seedConversation, seedMessage } from "../../helpers/message-fixtures.ts";
import { seedPackage, seedRun } from "../../helpers/seed.ts";
import { logger } from "../../../src/lib/logger.ts";
import {
  appendTranscriptEntries,
  appendTranscriptEntry,
  listTranscriptEntries,
  type TranscriptOwner,
  type TranscriptReadOwner,
} from "../../../src/services/state/transcript.ts";

const log = (message: string) => transcriptStep("log", "info", { message });

describe("transcript store", () => {
  let ctx: TestContext;
  let runId: string;

  async function seedRunIn(owner: TestContext): Promise<string> {
    const pkg = await seedPackage({ orgId: owner.orgId });
    const run = await seedRun({
      packageId: pkg.id,
      orgId: owner.orgId,
      spaceId: owner.defaultSpaceId,
      status: "running",
    });
    return run.id;
  }

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "transcript-store" });
    runId = await seedRunIn(ctx);
  });

  it("appends in order and lists page by page after a position", async () => {
    const owner: TranscriptOwner = { runId };
    const ids = await appendTranscriptEntries({ orgId: ctx.orgId }, owner, [
      log("one"),
      log("two"),
      log("three"),
    ]);
    expect(ids).toHaveLength(3);
    expect([...ids].sort((a, b) => a - b)).toEqual(ids);
    expect(await appendTranscriptEntries({ orgId: ctx.orgId }, owner, [])).toEqual([]);

    const read: TranscriptReadOwner = { runId };
    const first = await listTranscriptEntries({ orgId: ctx.orgId }, read, { limit: 2 });
    expect(first).toEqual([
      { ...log("one"), id: String(ids[0]), turn_id: runId },
      { ...log("two"), id: String(ids[1]), turn_id: runId },
    ]);
    const rest = await listTranscriptEntries({ orgId: ctx.orgId }, read, {
      afterId: Number(first[1]!.id),
      limit: 2,
    });
    expect(rest).toEqual([{ ...log("three"), id: String(ids[2]), turn_id: runId }]);
  });

  it("lists nothing of a run to another organization", async () => {
    await appendTranscriptEntry({ orgId: ctx.orgId }, { runId }, log("private"));
    const other = await createTestContext({ orgSlug: "transcript-other" });

    expect(await listTranscriptEntries({ orgId: other.orgId }, { runId }, { limit: 10 })).toEqual(
      [],
    );
  });

  it("gives a tool call's arguments back in the key order the model wrote them", async () => {
    const written = { question: "?", options: [{ label: "a", id: 1 }], a: { zz: 1, b: 2 } };
    await appendTranscriptEntry(
      { orgId: ctx.orgId },
      { runId },
      {
        kind: "message",
        role: "assistant",
        parts: [{ type: "tool_call", id: "call_1", name: "ask", arguments: written }],
      },
    );
    const [stored] = await listTranscriptEntries({ orgId: ctx.orgId }, { runId }, { limit: 1 });
    const [call] = (stored as { parts: { arguments: unknown }[] }).parts;
    expect(JSON.stringify(call!.arguments)).toBe(JSON.stringify(written));
  });

  it("stores a run's system instructions, and refuses them on a conversation", async () => {
    const system: TranscriptEntryBody = {
      kind: "message",
      role: "system",
      parts: [{ type: "text", content: "## System" }],
    };
    const [id] = await appendTranscriptEntries({ orgId: ctx.orgId }, { runId }, [system]);
    expect(await listTranscriptEntries({ orgId: ctx.orgId }, { runId }, { limit: 10 })).toEqual([
      { ...system, id: String(id), turn_id: runId },
    ]);
    await expect(
      appendTranscriptEntries({ orgId: ctx.orgId }, { chatSessionId: "chat_x", turnId: "trn_x" }, [
        log("kept out"),
        system,
      ]),
    ).rejects.toThrow("records no system message");
  });

  it("bounds an entry over the byte limit, keeping every part, and says so", async () => {
    const warn = spyOn(logger, "warn");
    try {
      const entry: TranscriptEntryBody = {
        kind: "message",
        role: "assistant",
        parts: Array.from({ length: 12 }, (_, i) => ({
          type: "text" as const,
          content: `${i}`.padEnd(60 * 1024, "x"),
        })),
      };

      await appendTranscriptEntry({ orgId: ctx.orgId }, { runId }, entry);

      const [stored] = await listTranscriptEntries({ orgId: ctx.orgId }, { runId }, { limit: 1 });
      expect(Buffer.byteLength(JSON.stringify(stored), "utf8")).toBeLessThanOrEqual(
        TRANSCRIPT_ENTRY_BYTE_LIMIT,
      );
      expect(stored).toMatchObject({ kind: "message", role: "assistant" });
      expect((stored as { parts: unknown[] }).parts).toHaveLength(12);
      expect(warn.mock.calls.map((call) => call[0])).toContain(
        "transcript entry over the byte limit: bounded",
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("cuts a run's task over the limit, never what a person wrote in a conversation", async () => {
    const scope = { orgId: ctx.orgId };
    // Twice as long in JSON: over the limit by itself.
    const words = "\n".repeat(AGENT_MESSAGE_MAX_BYTES);
    const partsOf = async (id: string) => {
      const [stored] = await listTranscriptEntries(scope, { runId: id }, { limit: 1 });
      return (stored as Extract<TranscriptEntryBody, { role: "user" }>).parts;
    };

    await appendTranscriptEntry(scope, { runId }, said("user", words));
    const [task] = await partsOf(runId);
    expect(task).toMatchObject({
      type: "text",
      content: expect.stringMatching(/\n…\(truncated, 262144 bytes\)$/),
    });

    const message = await seedMessage(ctx, null, await seedConversation(ctx), { entries: [] });
    const section = { key: "spaces", text: "x".repeat(TRANSCRIPT_ENTRY_BYTE_LIMIT) };
    await appendTranscriptEntry(
      scope,
      { runId: message.id },
      {
        kind: "message",
        role: "user",
        parts: [
          { type: "platform", now: "2026-12-30T08:00:00Z", sections: [section] },
          { type: "text", content: words },
        ],
      },
    );
    const [platform, text] = await partsOf(message.id);
    expect(platform).toMatchObject({
      sections: [{ key: "spaces", text: expect.stringMatching(/x…\(truncated, 524288 bytes\)$/) }],
    });
    expect(text?.type === "text" && text.content === words).toBe(true);
  });

  it("stores an entry within the limit whole, however long its parts", async () => {
    const entry: TranscriptEntryBody = {
      kind: "message",
      role: "tool",
      parts: [
        {
          type: "tool_call_response",
          id: "call_1",
          response: { content: [{ type: "text", text: "x".repeat(400 * 1024) }] },
          is_error: false,
        },
      ],
    };

    await appendTranscriptEntry({ orgId: ctx.orgId }, { runId }, entry);

    const [stored] = await listTranscriptEntries({ orgId: ctx.orgId }, { runId }, { limit: 1 });
    expect(stored).toMatchObject(entry);
  });

  it("commits the appends of one owner in the order their positions were taken", async () => {
    const owner: TranscriptOwner = { runId };
    const scope = { orgId: ctx.orgId };
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let firstTaken!: () => void;
    const taken = new Promise<void>((resolve) => (firstTaken = resolve));

    const first = db.transaction(async (tx) => {
      const [id] = await appendTranscriptEntries(scope, owner, [log("first")], tx);
      firstTaken();
      await gate;
      order.push("first committed");
      return id!;
    });
    await taken;
    const second = appendTranscriptEntry(scope, owner, log("second")).then((id) => {
      order.push("second committed");
      return id;
    });
    await Bun.sleep(100);
    release();
    const [firstId, secondId] = await Promise.all([first, second]);

    expect(order).toEqual(["first committed", "second committed"]);
    expect(secondId).toBeGreaterThan(firstId);
    const [head] = await listTranscriptEntries(scope, { runId }, { limit: 1 });
    expect(head!.id).toBe(String(firstId));
  });

  it("leaves out the roles a reader is not given, in pages and by position", async () => {
    const entries: TranscriptEntryBody[] = [
      { kind: "message", role: "system", parts: [{ type: "text", content: "prompt" }] },
      { kind: "message", role: "user", parts: [{ type: "text", content: "task" }] },
      log("kept"),
    ];
    const [systemId, userId, stepId] = await appendTranscriptEntries(
      { orgId: ctx.orgId },
      { runId },
      entries,
    );
    const scope = { orgId: ctx.orgId };

    const noTask = new Set<"system" | "user">(["user"]);
    expect(
      (await listTranscriptEntries(scope, { runId }, { limit: 10 }, noTask)).map((e) => e.id),
    ).toEqual([String(systemId), String(stepId)]);
    expect(
      (
        await listTranscriptEntries(scope, { runId }, { limit: 1 }, new Set(["system", "user"]))
      ).map((e) => e.id),
    ).toEqual([String(stepId)]);
    const idsOf = async (withheld?: Set<"system" | "user">) =>
      (await listTranscriptEntries(scope, { runId }, { limit: 10 }, withheld)).map((e) => e.id);
    expect(await idsOf(noTask)).not.toContain(String(userId));
    expect(await idsOf()).toContain(String(userId));
  });

  it("lists the two messages holding a tool call, whole, among what the reader is given", async () => {
    const scope = { orgId: ctx.orgId };
    const calls = (...ids: string[]): TranscriptEntryBody => ({
      kind: "message",
      role: "assistant",
      parts: [
        { type: "text", content: "looking" },
        // An argument that looks like a part is none.
        ...ids.map((id) => ({
          type: "tool_call" as const,
          id,
          name: "docs__search",
          arguments: { parts: [{ type: "tool_call", id: "toolu_quoted" }] },
        })),
      ],
      finish_reason: "tool_call",
    });
    const answers = (id: string): TranscriptEntryBody => ({
      kind: "message",
      role: "tool",
      parts: [{ type: "tool_call_response", id, response: "found", is_error: false }],
    });
    const launched = transcriptStep("run_launched", "info", { tool_call_id: "toolu_a" });
    // No role withheld holds a tool call today: the filter composes with the rule all the same.
    const withheldCall = {
      kind: "message",
      role: "user",
      parts: [{ type: "tool_call", id: "toolu_a", name: "x", arguments: {} }],
    } as unknown as TranscriptEntryBody;
    const ids = await appendTranscriptEntries(scope, { runId }, [
      withheldCall,
      calls("toolu_a", "toolu_b"),
      launched,
      answers("toolu_b"),
      answers("toolu_a"),
      calls("toolu_c"),
    ]);
    const otherRun = await seedRunIn(ctx);
    await appendTranscriptEntries(scope, { runId: otherRun }, [calls("toolu_other")]);

    const holding = (toolCallId: string, page: { afterId?: number; limit?: number } = {}) =>
      listTranscriptEntries(
        scope,
        { runId },
        { limit: 10, ...page, toolCallId },
        new Set(["system", "user"]),
      );
    expect(await holding("toolu_a")).toEqual([
      { ...calls("toolu_a", "toolu_b"), id: String(ids[1]), turn_id: runId },
      { ...answers("toolu_a"), id: String(ids[4]), turn_id: runId },
    ]);
    expect((await holding("toolu_a", { limit: 1 })).map((e) => e.id)).toEqual([String(ids[1])]);
    expect((await holding("toolu_a", { afterId: ids[1]! })).map((e) => e.id)).toEqual([
      String(ids[4]),
    ]);
    // Unknown, quoted in an argument, or another run's.
    for (const id of ["toolu_none", "toolu_quoted", "toolu_other"]) {
      expect([id, await holding(id)]).toEqual([id, []]);
    }
  });

  it("leaves out a compaction's summary with the task it restates", async () => {
    const scope = { orgId: ctx.orgId };
    const compaction: TranscriptEntryBody = {
      kind: "step",
      level: "info",
      type: "compaction",
      data: { summary: "The task was: audit the Q3 ledger." },
    };
    const [taskId, compactionId, logId] = await appendTranscriptEntries(scope, { runId }, [
      { kind: "message", role: "user", parts: [{ type: "text", content: "task" }] },
      compaction,
      log("kept"),
    ]);
    const idsOf = async (withheld?: Set<"system" | "user">) =>
      (await listTranscriptEntries(scope, { runId }, { limit: 10 }, withheld)).map((e) => e.id);

    expect(await idsOf(new Set(["system", "user"]))).toEqual([String(logId)]);
    expect(await idsOf(new Set(["user"]))).toEqual([String(logId)]);
    // The instructions alone withheld: the task is served, and so is what restates it.
    expect(await idsOf(new Set(["system"]))).toEqual(
      [taskId, compactionId, logId].map((id) => String(id)),
    );
    expect(await idsOf()).toContain(String(compactionId));
  });

  it("serves each entry with the turn it belongs to: a run's id, a conversation turn's id", async () => {
    const scope = { orgId: ctx.orgId };
    await appendTranscriptEntry(scope, { runId }, log("run"));
    const [runEntry] = await listTranscriptEntries(scope, { runId }, { limit: 1 });
    expect(runEntry!.turn_id).toBe(runId);

    const chatSessionId = `chs_${crypto.randomUUID()}`;
    await db
      .insert(chatSessions)
      .values({ id: chatSessionId, orgId: ctx.orgId, userId: ctx.user.id });
    const owner = { chatSessionId, turnId: "trn_first" };
    await appendTranscriptEntry(scope, owner, log("first"));
    await appendTranscriptEntry(scope, { ...owner, turnId: "trn_second" }, log("second"));
    const turns = await listTranscriptEntries(scope, { chatSessionId }, { limit: 10 });
    expect(turns.map((e) => e.turn_id)).toEqual(["trn_first", "trn_second"]);
  });
});
