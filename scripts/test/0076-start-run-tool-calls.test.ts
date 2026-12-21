// SPDX-License-Identifier: Apache-2.0

/**
 * Migration `0076`: a stored call of the platform's `run_and_wait` tool is renamed `start_run`, in
 * a conversation's transcript and in a run's. Text naming the tool, an integration's namespaced
 * tool and a call already renamed stay as they are; a dry run writes nothing, a second run finds
 * nothing.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { chatSessions, transcriptEntries } from "@appstrate/db/schema";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import {
  namespacedRunAndWaitEntries,
  pendingStartRunRenames,
  renameRunAndWaitCalls,
  runStartRunToolCalls,
} from "../migration/0076-start-run-tool-calls.ts";
import { truncateAll } from "../../apps/api/test/helpers/db.ts";
import { createTestContext, type TestContext } from "../../apps/api/test/helpers/auth.ts";
import { seedPackage, seedRun } from "../../apps/api/test/helpers/seed.ts";

const call = (id: string, name: string) => ({
  type: "tool_call" as const,
  id,
  name,
  arguments: { scope: "@acme", name: "triage" },
});

/** An assistant entry: a text naming the tool, then `calls`. */
const assistant = (...calls: ReturnType<typeof call>[]): TranscriptEntryBody => ({
  kind: "message",
  role: "assistant",
  parts: [{ type: "text", content: "Je lance `run_and_wait`." }, ...calls],
  finish_reason: "tool_call",
});

/** The tool entry answering call `id`, its response text naming the retired tool. */
const response = (id: string): TranscriptEntryBody => ({
  kind: "message",
  role: "tool",
  parts: [
    {
      type: "tool_call_response",
      id,
      response: { content: [{ type: "text", text: "never call `run_and_wait` again" }] },
      is_error: false,
    },
  ],
});

describe("renameRunAndWaitCalls (0076)", () => {
  it("renames each run_and_wait call and keeps every other field and part", () => {
    const { entry, renamed } = renameRunAndWaitCalls(
      assistant(call("c1", "run_and_wait"), call("c2", "search"), call("c3", "run_and_wait")),
    );
    expect(renamed).toBe(2);
    expect(entry).toEqual(
      assistant(call("c1", "start_run"), call("c2", "search"), call("c3", "start_run")),
    );
  });

  it("returns the same entry when it holds no run_and_wait call", () => {
    for (const entry of [
      assistant(call("c1", "start_run")),
      assistant(call("c1", "self__run_and_wait"), call("c2", "mcp__platform__run_and_wait")),
      response("c1"),
      { kind: "message", role: "user", parts: [{ type: "text", content: "run_and_wait" }] },
      { kind: "step", type: "log", level: "info", data: { tool: "run_and_wait" } },
    ] satisfies TranscriptEntryBody[]) {
      const result = renameRunAndWaitCalls(entry);
      expect(result.renamed).toBe(0);
      expect(result.entry).toBe(entry);
    }
  });
});

describe("0076 — run_and_wait calls renamed", () => {
  let ctx: TestContext;
  const lines: string[] = [];
  const run = (apply: boolean) => runStartRunToolCalls({ apply, out: (line) => lines.push(line) });

  beforeEach(async () => {
    await truncateAll();
    lines.length = 0;
    ctx = await createTestContext({ orgSlug: "mig0076" });
  });

  async function conversation(orgId: string, userId: string): Promise<string> {
    const id = `chs_${crypto.randomUUID().replace(/-/g, "")}`;
    await db.insert(chatSessions).values({ id, orgId, userId });
    return id;
  }

  /** Stores `entries` in conversation `chatSessionId` of `orgId`, in order; returns their ids. */
  async function storeInConversation(
    orgId: string,
    chatSessionId: string,
    entries: TranscriptEntryBody[],
  ): Promise<number[]> {
    const rows = await db
      .insert(transcriptEntries)
      .values(
        entries.map((entry) => ({
          orgId,
          chatSessionId,
          turnId: "trn_1",
          kind: entry.kind,
          entry,
        })),
      )
      .returning({ id: transcriptEntries.id });
    return rows.map((row) => row.id);
  }

  const stored = async (id: number) =>
    (await db.select().from(transcriptEntries).where(eq(transcriptEntries.id, id)))[0]!.entry;

  it("writes nothing on a dry run, renames once on --apply, then finds nothing", async () => {
    const sessionId = await conversation(ctx.orgId, ctx.user.id);
    const [retired, answer, renamed, namespaced] = await storeInConversation(ctx.orgId, sessionId, [
      assistant(call("c1", "run_and_wait"), call("c2", "describe")),
      response("c1"),
      assistant(call("c3", "start_run")),
      assistant(call("c4", "self__run_and_wait")),
    ]);
    await seedPackage({ id: "@mig0076/triage", orgId: ctx.orgId });
    const parent = await seedRun({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      packageId: "@mig0076/triage",
    });
    const [inRun] = await db
      .insert(transcriptEntries)
      .values({
        orgId: ctx.orgId,
        runId: parent.id,
        turnId: parent.id,
        kind: "message",
        entry: assistant(call("r1", "run_and_wait")),
      })
      .returning({ id: transcriptEntries.id });
    const untouched = await Promise.all(
      [answer!, renamed!, namespaced!].map(async (id) => [id, await stored(id)] as const),
    );

    expect(await pendingStartRunRenames()).toEqual({ entries: 2, calls: 2 });
    expect(await namespacedRunAndWaitEntries()).toBe(1);
    await run(false);
    expect(lines).toContain("before — entries: 2, run_and_wait calls: 2");
    expect(lines).toContain(
      "left as is — entries calling a namespaced <ns>__run_and_wait (an integration's tool): 1",
    );
    expect(lines).toContain("0076: DRY RUN — nothing written. Re-run with --apply to commit.");
    expect(await stored(retired!)).toEqual(
      assistant(call("c1", "run_and_wait"), call("c2", "describe")),
    );

    lines.length = 0;
    await run(true);
    expect(lines).toContain("renamed — entries: 2, run_and_wait calls: 2");
    expect(lines).toContain("after — entries: 0, run_and_wait calls: 0");
    expect(lines).toContain("0076: APPLIED — committed.");
    expect(await stored(retired!)).toEqual(
      assistant(call("c1", "start_run"), call("c2", "describe")),
    );
    expect(await stored(inRun!.id)).toEqual(assistant(call("r1", "start_run")));
    for (const [id, before] of untouched) expect(await stored(id)).toEqual(before);

    const after = await stored(retired!);
    lines.length = 0;
    await run(true);
    expect(lines).toContain("before — entries: 0, run_and_wait calls: 0");
    expect(lines).toContain("renamed — entries: 0, run_and_wait calls: 0");
    expect(lines).toContain("0076: APPLIED — committed.");
    expect(await stored(retired!)).toEqual(after);
  });

  it("renames every call across pages of 100 and across organizations", async () => {
    const other = await createTestContext({ orgSlug: "mig0076other" });
    const mine = await conversation(ctx.orgId, ctx.user.id);
    const theirs = await conversation(other.orgId, other.user.id);
    const ids = [
      ...(await storeInConversation(
        ctx.orgId,
        mine,
        Array.from({ length: 150 }, (_, i) => assistant(call(`m${i}`, "run_and_wait"))),
      )),
      ...(await storeInConversation(
        other.orgId,
        theirs,
        Array.from({ length: 55 }, (_, i) =>
          assistant(call(`t${i}`, "run_and_wait"), call(`u${i}`, "run_and_wait")),
        ),
      )),
    ];

    expect(await pendingStartRunRenames()).toEqual({ entries: 205, calls: 260 });
    await run(true);
    expect(lines).toContain("renamed — entries: 205, run_and_wait calls: 260");
    expect(lines).toContain("after — entries: 0, run_and_wait calls: 0");
    for (const index of [0, 99, 100, 149]) {
      expect(await stored(ids[index]!)).toEqual(assistant(call(`m${index}`, "start_run")));
    }
    expect(await stored(ids[204]!)).toEqual(
      assistant(call("t54", "start_run"), call("u54", "start_run")),
    );
  });
});
