// SPDX-License-Identifier: Apache-2.0

/**
 * Where a run and the runs launched below it stand (#2775), read from seeded rows. The read rule
 * itself is the route's (`test/integration/routes/run-progress.test.ts`).
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { runs, transcriptEntries } from "@appstrate/db/schema";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { transcriptStep } from "@appstrate/afps-runtime/events";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedAgent, seedRun } from "../../helpers/seed.ts";
import { appendTranscriptEntries } from "../../../src/services/state/transcript.ts";
import { RUN_PROGRESS_MAX_RUNS, readRunProgress } from "../../../src/services/run-progress.ts";
import { RUN_TREE_MAX_LIVING_DESCENDANTS } from "../../../src/services/state/runs.ts";

const log = (message: string, level: "info" | "warn" = "info") =>
  transcriptStep("log", level, { message });

const calls = (...parts: Array<[id: string, name: string]>): TranscriptEntryBody => ({
  kind: "message",
  role: "assistant",
  parts: [
    { type: "text", content: "SECRET assistant text" },
    ...parts.map(([id, name]) => ({
      type: "tool_call" as const,
      id,
      name,
      arguments: { q: "SECRET argument" },
    })),
  ],
});

const answers = (id: string): TranscriptEntryBody => ({
  kind: "message",
  role: "tool",
  parts: [{ type: "tool_call_response", id, response: "SECRET response", is_error: false }],
});

describe("readRunProgress", () => {
  let ctx: TestContext;
  let agentId: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "progress" });
    agentId = `@${ctx.org.slug}/agent`;
    await seedAgent({ id: agentId, orgId: ctx.orgId, createdBy: ctx.user.id });
  });

  const seed = (overrides: Partial<Parameters<typeof seedRun>[0]> = {}) =>
    seedRun({
      packageId: agentId,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      status: "running",
      ...overrides,
    });
  const record = (runId: string, ...entries: TranscriptEntryBody[]) =>
    appendTranscriptEntries({ orgId: ctx.orgId }, { runId }, entries);
  const read = async (runId: string) => (await readRunProgress({ orgId: ctx.orgId }, runId))!;
  const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1000);

  it("lists the run, then every run launched below it in launch order", async () => {
    const root = await seed({ startedAt: secondsAgo(100), agentName: "Lead" });
    const tree = { rootRunId: root.id };
    const late = await seed({ originRunId: root.id, ...tree, startedAt: secondsAgo(20) });
    const early = await seed({
      originRunId: root.id,
      ...tree,
      startedAt: secondsAgo(80),
      completedAt: secondsAgo(50),
      status: "failed",
    });
    const below = await seed({ originRunId: early.id, ...tree, startedAt: secondsAgo(60) });
    // Launched by the root through the MCP server: an origin, no tree.
    await seed({ originRunId: root.id });

    const progress = await read(root.id);
    expect(progress).toMatchObject({ id: root.id, omitted_runs: 0 });
    expect(progress.runs.map((run) => [run.id, run.origin_run_id])).toEqual([
      [root.id, null],
      [early.id, root.id],
      [below.id, early.id],
      [late.id, root.id],
    ]);
    expect(progress.runs[0]).toMatchObject({
      packageId: agentId,
      agent_name: "Lead",
      status: "running",
      completed_at: null,
      last_activity_at: null,
      calling_tool: null,
      log: [],
    });
    expect(progress.runs[0]!.elapsed_seconds).toBeWithin(100, 130);
    expect(progress.runs[1]).toMatchObject({ status: "failed", elapsed_seconds: 30 });
    // A run of the middle answers for its own branch.
    expect((await read(early.id)).runs.map((run) => run.id)).toEqual([early.id, below.id]);
  });

  it("gives the last five log lines of each run, oldest first, cut to 300 characters", async () => {
    const root = await seed();
    const child = await seed({ originRunId: root.id, rootRunId: root.id });
    await record(root.id, ...[1, 2, 3, 4, 5, 6, 7].map((n) => log(`line ${n}`)));
    await record(child.id, log("é".repeat(300)), log("x".repeat(301), "warn"));
    const [first, second] = (await read(root.id)).runs;
    expect(first!.log.map((line) => line.message)).toEqual([3, 4, 5, 6, 7].map((n) => `line ${n}`));
    expect(first!.log[0]).toEqual({
      at: expect.stringMatching(/^\d{4}-.*Z$/),
      level: "info",
      message: "line 3",
    });
    expect(second!.log.map(({ level, message }) => ({ level, message }))).toEqual([
      { level: "info", message: "é".repeat(300) },
      { level: "warn", message: `${"x".repeat(299)}…` },
    ]);
  });

  it("names the tool a living run waits for, and only that", async () => {
    const root = await seed();
    const tool = async () => (await read(root.id)).runs[0]!.calling_tool;
    await record(root.id, calls(["a", "search"], ["b", "fetch"]));
    expect(await tool()).toBe("search");
    await record(root.id, answers("a"), log("half way"));
    expect(await tool()).toBe("fetch");
    await record(root.id, answers("b"));
    expect(await tool()).toBeNull();
    // An id used again in a later message is that message's own call.
    await record(root.id, calls(["a", "search_again"]));
    expect(await tool()).toBe("search_again");
    await db.update(runs).set({ status: "timeout" }).where(eq(runs.id, root.id));
    expect(await tool()).toBeNull();
  });

  it("names no tool of a message that failed or was stopped: its calls never ran", async () => {
    for (const finish_reason of ["error", "cancelled"] as const) {
      const run = await seed();
      await record(run.id, calls(["a", "search"]), answers("a"), {
        ...calls(["b", "fetch"]),
        finish_reason,
      } as TranscriptEntryBody);
      expect((await read(run.id)).runs[0]!.calling_tool).toBeNull();
    }
  });

  it("dates the last activity by the transcript's last entry, whatever its kind", async () => {
    const root = await seed();
    const [, id] = await record(root.id, log("first"), answers("a"));
    const at = new Date("2026-05-01T10:00:00.000Z");
    await db.update(transcriptEntries).set({ createdAt: at }).where(eq(transcriptEntries.id, id!));
    expect((await read(root.id)).runs[0]!.last_activity_at).toBe(at.toISOString());
  });

  it("carries no message text, no tool argument and no tool response", async () => {
    const root = await seed();
    await record(
      root.id,
      { kind: "message", role: "system", parts: [{ type: "text", content: "SECRET system" }] },
      { kind: "message", role: "user", parts: [{ type: "text", content: "SECRET task" }] },
      transcriptStep("compaction", "info", { summary: "SECRET summary" }),
      transcriptStep("warning", "warn", { message: "SECRET warning" }),
      calls(["a", "search"], ["b", "fetch"]),
      answers("a"),
      log("reading"),
    );
    const text = JSON.stringify(await read(root.id));
    expect(text).toContain("reading");
    expect(text).toContain("fetch");
    expect(text).not.toContain("SECRET");
  });

  it("over its cap, leaves out the runs that ended first and says how many", async () => {
    expect(RUN_PROGRESS_MAX_RUNS).toBeGreaterThan(RUN_TREE_MAX_LIVING_DESCENDANTS + 1);
    const root = await seed({ startedAt: secondsAgo(1000) });
    const tree = { originRunId: root.id, rootRunId: root.id };
    // Launched first and still running: kept, though every ended one is newer.
    const living = await seed({ ...tree, startedAt: secondsAgo(900) });
    const ended: string[] = [];
    for (let i = 0; i < RUN_PROGRESS_MAX_RUNS; i++) {
      const row = await seed({
        ...tree,
        status: "success",
        startedAt: secondsAgo(800 - i),
        completedAt: secondsAgo(400 - i),
      });
      ended.push(row.id);
    }
    const progress = await read(root.id);
    expect(progress.omitted_runs).toBe(2);
    expect(progress.runs.map((run) => run.id)).toEqual([root.id, living.id, ...ended.slice(2)]);
  });

  it("answers null for a run of another organization, or none", async () => {
    const root = await seed();
    const other = await createTestContext({ orgSlug: "elsewhere" });
    expect(await readRunProgress({ orgId: other.orgId }, root.id)).toBeNull();
    expect(await readRunProgress({ orgId: ctx.orgId }, "run_unknown")).toBeNull();
  });
});
