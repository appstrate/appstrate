// SPDX-License-Identifier: Apache-2.0

/**
 * The transcript store (`services/state/transcript.ts`): appends keep their order and are read
 * back page by page within the caller's organization, and an entry over the store's budget is
 * bounded, never dropped.
 */

import { describe, it, expect, beforeEach, spyOn } from "bun:test";
import { db } from "@appstrate/db/client";
import { transcriptStep } from "@appstrate/afps-runtime/events";
import {
  TRANSCRIPT_ENTRY_BYTE_LIMIT,
  TRANSCRIPT_PART_BYTE_LIMIT,
  type TranscriptEntryBody,
} from "@appstrate/core/transcript";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage, seedRun } from "../../helpers/seed.ts";
import { logger } from "../../../src/lib/logger.ts";
import {
  appendTranscriptEntries,
  appendTranscriptEntry,
  listTranscriptEntries,
  readTranscriptEntry,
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
      { ...log("one"), id: String(ids[0]) },
      { ...log("two"), id: String(ids[1]) },
    ]);
    const rest = await listTranscriptEntries({ orgId: ctx.orgId }, read, {
      afterId: Number(first[1]!.id),
      limit: 2,
    });
    expect(rest).toEqual([{ ...log("three"), id: String(ids[2]) }]);
  });

  it("lists nothing of a run to another organization", async () => {
    await appendTranscriptEntry({ orgId: ctx.orgId }, { runId }, log("private"));
    const other = await createTestContext({ orgSlug: "transcript-other" });

    expect(await listTranscriptEntries({ orgId: other.orgId }, { runId }, { limit: 10 })).toEqual(
      [],
    );
  });

  it("stores a run's system instructions, and refuses them on a conversation", async () => {
    const system: TranscriptEntryBody = {
      kind: "message",
      role: "system",
      parts: [{ type: "text", content: "## System" }],
    };
    const [id] = await appendTranscriptEntries({ orgId: ctx.orgId }, { runId }, [system]);
    expect(await listTranscriptEntries({ orgId: ctx.orgId }, { runId }, { limit: 10 })).toEqual([
      { ...system, id: String(id) },
    ]);
    await expect(
      appendTranscriptEntries({ orgId: ctx.orgId }, { chatSessionId: "chat_x", turnId: "trn_x" }, [
        log("kept out"),
        system,
      ]),
    ).rejects.toThrow("records no system message");
  });

  it("bounds an entry over the store's budget, keeping every part, and says so", async () => {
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
        "transcript entry over the store's budget: bounded",
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("bounds every part of an entry under the entry budget too", async () => {
    const entry: TranscriptEntryBody = {
      kind: "message",
      role: "assistant",
      parts: [{ type: "text", content: "x".repeat(200 * 1024) }],
    };
    expect(Buffer.byteLength(JSON.stringify(entry), "utf8")).toBeLessThan(
      TRANSCRIPT_ENTRY_BYTE_LIMIT,
    );

    await appendTranscriptEntry({ orgId: ctx.orgId }, { runId }, entry);

    const [stored] = await listTranscriptEntries({ orgId: ctx.orgId }, { runId }, { limit: 1 });
    const content = (stored as unknown as { parts: [{ content: string }] }).parts[0].content;
    // The cut's marker rides on top of the budget.
    expect(Buffer.byteLength(content, "utf8")).toBeLessThan(TRANSCRIPT_PART_BYTE_LIMIT + 256);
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
    expect(await readTranscriptEntry(scope, { runId }, userId!, noTask)).toBeNull();
    expect(await readTranscriptEntry(scope, { runId }, userId!)).not.toBeNull();
  });
});
