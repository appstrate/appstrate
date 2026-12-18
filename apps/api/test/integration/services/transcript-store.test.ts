// SPDX-License-Identifier: Apache-2.0

/**
 * The transcript store (`services/state/transcript.ts`): appends keep their order and are read
 * back page by page within the caller's organization, and an entry over the store's budget is
 * bounded, never dropped.
 */

import { describe, it, expect, beforeEach, spyOn } from "bun:test";
import { transcriptStep } from "@appstrate/afps-runtime/events";
import { TRANSCRIPT_ENTRY_BYTE_LIMIT, type TranscriptEntryBody } from "@appstrate/core/transcript";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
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
});
