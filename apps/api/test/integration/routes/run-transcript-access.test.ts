// SPDX-License-Identifier: Apache-2.0

/**
 * Who is given which messages of a run's transcript. The `system` message holds the agent's
 * prompt and the `user` message the task with the input's editor-imposed values, so every read
 * path (the page, the live stream, the MCP follow) withholds them from a reader without
 * `agents:read` in the run's space, as `runs.input` is; an inline run's package is caller-provided
 * and stays visible; a system agent's prompt is nobody's.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { createNotifyTriggers } from "@appstrate/db/notify";
import type { PublicTranscriptEntry, TranscriptEntryBody } from "@appstrate/core/transcript";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import { seedAgent, seedRun } from "../../helpers/seed.ts";
import { collectSSEEvents } from "../../helpers/sse.ts";
import { dropNotifyTriggers } from "../../helpers/notify-triggers.ts";
import { initRealtime } from "../../../src/services/realtime.ts";
import { appendTranscriptEntries } from "../../../src/services/state/transcript.ts";
import { followRunTranscript } from "../../../src/services/realtime-access.ts";

const app = getTestApp();

const PROMPT = "SECRET agent prompt";
const TASK = "SECRET task with locked value";

const entries: TranscriptEntryBody[] = [
  { kind: "message", role: "system", parts: [{ type: "text", content: PROMPT }] },
  { kind: "message", role: "user", parts: [{ type: "text", content: TASK }] },
  { kind: "message", role: "assistant", parts: [{ type: "text", content: "done" }] },
  { kind: "step", type: "log", level: "info", data: { message: "a step" } },
];

type Roles = Array<"system" | "user" | "assistant" | "step">;
const rolesOf = (served: Array<{ kind: string; role?: string }>): Roles =>
  served.map((e) => (e.kind === "step" ? "step" : (e.role as "system" | "user" | "assistant")));

describe("a run's transcript, by who reads it", () => {
  let ctx: TestContext;
  let runner: TestContext;
  let operator: TestContext;

  beforeAll(async () => {
    await initRealtime();
    await createNotifyTriggers(db);
  });

  afterAll(async () => {
    await dropNotifyTriggers();
  });

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "transcript-access" });
    runner = await memberContext(ctx, "member", "runner");
    operator = await memberContext(ctx, "member", "operator");
  });

  /** A finished run of `reader`, launched from `pkg`, holding the four entries. */
  async function seedStoredRun(reader: TestContext, pkg: { id: string }): Promise<string> {
    const run = await seedRun({
      packageId: pkg.id,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: reader.user.id,
      status: "success",
    });
    await appendTranscriptEntries({ orgId: ctx.orgId }, { runId: run.id }, entries);
    return run.id;
  }

  async function page(reader: TestContext, runId: string): Promise<Roles> {
    const res = await app.request(`/api/runs/${runId}/transcript`, {
      headers: authHeaders(reader),
    });
    expect(res.status).toBe(200);
    return rolesOf(((await res.json()) as { data: PublicTranscriptEntry[] }).data);
  }

  async function streamed(reader: TestContext, runId: string): Promise<Roles> {
    const res = await app.request(
      `/api/realtime/transcript?runId=${runId}&orgId=${reader.orgId}&spaceId=${reader.defaultSpaceId}`,
      { headers: { Cookie: reader.cookie, Accept: "text/event-stream" } },
    );
    expect(res.status).toBe(200);
    const frames = await collectSSEEvents(res.body!, Infinity, {
      ignoreEvents: ["ping"],
      until: (frame) => frame.event === "end",
    });
    expect(frames.at(-1)!.event).toBe("end");
    return rolesOf(
      frames
        .filter((f) => f.event === "entry")
        .map((f) => JSON.parse(f.data) as PublicTranscriptEntry),
    );
  }

  async function followed(
    reader: TestContext,
    permissions: string[],
    runId: string,
  ): Promise<Roles> {
    const seen: PublicTranscriptEntry[] = [];
    const stop = followRunTranscript(
      {
        scope: { orgId: reader.orgId, spaceId: reader.defaultSpaceId },
        actor: { type: "user", id: reader.user.id },
        permissions: new Set(permissions),
        ceilingAllows: () => true,
      },
      runId,
      (entry) => seen.push(entry),
    );
    for (let i = 0; i < 100 && !seen.some((e) => e.kind === "step"); i++) await Bun.sleep(50);
    stop();
    return rolesOf(seen);
  }

  it("withholds the prompt and the task from a runner, on every path", async () => {
    const pkg = await seedAgent({ orgId: ctx.orgId });
    const runId = await seedStoredRun(runner, pkg);
    const given: Roles = ["assistant", "step"];

    expect(await page(runner, runId)).toEqual(given);
    expect(await streamed(runner, runId)).toEqual(given);
    expect(await followed(runner, ["runs:read", "agents:run"], runId)).toEqual(given);
  });

  it("pages a runner's transcript without losing the entries behind the withheld ones", async () => {
    const pkg = await seedAgent({ orgId: ctx.orgId });
    const runId = await seedStoredRun(runner, pkg);

    const first = await app.request(`/api/runs/${runId}/transcript?limit=1`, {
      headers: authHeaders(runner),
    });
    const body = (await first.json()) as { data: PublicTranscriptEntry[]; hasMore: boolean };
    expect(rolesOf(body.data)).toEqual(["assistant"]);
    expect(body.hasMore).toBe(true);
    const next = await app.request(
      `/api/runs/${runId}/transcript?limit=1&after=${body.data[0]!.id}`,
      { headers: authHeaders(runner) },
    );
    expect(rolesOf(((await next.json()) as { data: PublicTranscriptEntry[] }).data)).toEqual([
      "step",
    ]);
  });

  it("gives a reader of the agent's content everything", async () => {
    const pkg = await seedAgent({ orgId: ctx.orgId });
    const runId = await seedStoredRun(operator, pkg);
    const all: Roles = ["system", "user", "assistant", "step"];

    expect(await page(operator, runId)).toEqual(all);
    expect(await streamed(operator, runId)).toEqual(all);
    expect(await followed(operator, ["runs:read", "agents:read"], runId)).toEqual(all);
  });

  it("gives nobody a system agent's prompt, and its task only to a reader of its content", async () => {
    const pkg = await seedAgent({ id: "@system/agent-x", orgId: null, source: "system" });
    const mine = await seedStoredRun(operator, pkg);

    const noPrompt: Roles = ["user", "assistant", "step"];
    expect(await page(operator, mine)).toEqual(noPrompt);
    expect(await streamed(operator, mine)).toEqual(noPrompt);
    expect(await followed(operator, ["runs:read", "agents:read"], mine)).toEqual(noPrompt);

    const theirs = await seedStoredRun(runner, pkg);
    expect(await page(runner, theirs)).toEqual(["assistant", "step"]);
  });

  it("leaves an inline run's prompt and task to its caller, whatever its role", async () => {
    const pkg = await seedAgent({ orgId: ctx.orgId, ephemeral: true });
    const runId = await seedStoredRun(runner, pkg);
    const all: Roles = ["system", "user", "assistant", "step"];

    expect(await page(runner, runId)).toEqual(all);
    expect(await streamed(runner, runId)).toEqual(all);
    expect(await followed(runner, ["runs:read", "agents:run"], runId)).toEqual(all);
  });

  it("withholds them from the live entries of a run still running", async () => {
    const pkg = await seedAgent({ orgId: ctx.orgId });
    const run = await seedRun({
      packageId: pkg.id,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: runner.user.id,
      status: "running",
    });
    const res = await app.request(
      `/api/realtime/transcript?runId=${run.id}&orgId=${runner.orgId}&spaceId=${runner.defaultSpaceId}`,
      { headers: { Cookie: runner.cookie, Accept: "text/event-stream" } },
    );
    const frames = collectSSEEvents(res.body!, 2, { ignoreEvents: ["ping"] });
    await Bun.sleep(200);
    await appendTranscriptEntries({ orgId: ctx.orgId }, { runId: run.id }, [entries[0]!]);
    await appendTranscriptEntries({ orgId: ctx.orgId }, { runId: run.id }, [entries[1]!]);
    await appendTranscriptEntries({ orgId: ctx.orgId }, { runId: run.id }, [entries[2]!]);
    await appendTranscriptEntries({ orgId: ctx.orgId }, { runId: run.id }, [entries[3]!]);

    const received = (await frames).map((f) => JSON.parse(f.data) as PublicTranscriptEntry);
    expect(rolesOf(received)).toEqual(["assistant", "step"]);
  });
});
