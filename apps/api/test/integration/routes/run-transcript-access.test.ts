// SPDX-License-Identifier: Apache-2.0

/**
 * Who is given which messages of a run's transcript. The `system` message holds the platform's
 * instructions and the `user` message this run's data followed by the agent's prompt, so every
 * read path (the page, the live stream, the MCP follow) withholds both from a reader without
 * `agents:read` in the run's space, as `runs.input` is; an inline run's package is its launch's own
 * request and is served to every reader of the run; a system agent's prompt is nobody's. The stored messages are
 * rendered by the platform's own prompt renderer and the assertions read what is served.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { createNotifyTriggers } from "@appstrate/db/notify";
import { DEFAULT_TOOL_RESULT_BYTE_LIMIT } from "@appstrate/core/bounded-content";
import type { PublicTranscriptEntry, TranscriptEntryBody } from "@appstrate/core/transcript";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  memberHolding,
  type TestContext,
} from "../../helpers/auth.ts";
import { walkLinkPages } from "../../helpers/pagination.ts";
import { seedAgent, seedRun } from "../../helpers/seed.ts";
import { collectSSEEvents } from "../../helpers/sse.ts";
import { dropNotifyTriggers } from "../../helpers/notify-triggers.ts";
import { initRealtime } from "../../../src/services/realtime.ts";
import { appendTranscriptEntries } from "../../../src/services/state/transcript.ts";
import { renderPlatformPrompt } from "@appstrate/afps-runtime/bundle";
import { followRunTranscript } from "../../../src/services/realtime-access.ts";

const app = getTestApp();

const PROMPT_MARKER = "MARKER-agent-prompt-7f3a";
const INPUT_MARKER = "MARKER-input-value-91c2";
const CHECKPOINT_MARKER = "MARKER-checkpoint-4be8";
const MARKERS = [PROMPT_MARKER, INPUT_MARKER, CHECKPOINT_MARKER];

const rendered = renderPlatformPrompt({
  template: `You are the agent. ${PROMPT_MARKER}`,
  context: {
    runId: "run_transcript_access",
    input: { topic: INPUT_MARKER },
    checkpoint: { cursor: CHECKPOINT_MARKER },
  },
});

const entries: TranscriptEntryBody[] = [
  { kind: "message", role: "system", parts: [{ type: "text", content: rendered.systemPrompt }] },
  { kind: "message", role: "user", parts: [{ type: "text", content: rendered.task }] },
  { kind: "message", role: "assistant", parts: [{ type: "text", content: "done" }] },
  { kind: "step", type: "log", level: "info", data: { message: "a step" } },
];

type Roles = Array<"system" | "user" | "assistant" | "step">;
type Served = { roles: Roles; json: string };
const served = (list: PublicTranscriptEntry[]): Served => ({
  roles: list.map((e) =>
    e.kind === "step" ? "step" : (e.role as "system" | "user" | "assistant"),
  ),
  json: JSON.stringify(list),
});

/** The reader is given the markers of the stored prompt and task, all of them or none. */
function expectMarkers(got: Served, present: boolean): void {
  for (const marker of MARKERS) expect(got.json.includes(marker)).toBe(present);
}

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

  async function page(reader: TestContext, runId: string, query = ""): Promise<Served> {
    const res = await app.request(`/api/runs/${runId}/transcript${query}`, {
      headers: authHeaders(reader),
    });
    expect(res.status).toBe(200);
    return served(((await res.json()) as { data: PublicTranscriptEntry[] }).data);
  }

  async function streamed(reader: TestContext, runId: string): Promise<Served> {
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
    return served(
      frames
        .filter((f) => f.event === "entry")
        .map((f) => JSON.parse(f.data) as PublicTranscriptEntry),
    );
  }

  async function followed(
    reader: TestContext,
    permissions: string[],
    runId: string,
  ): Promise<Served> {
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
    return served(seen);
  }

  /** The three doors' answers for `reader`, each checked against the roles and the markers. */
  async function expectServed(
    doors: Served[],
    roles: Roles,
    markersPresent: boolean,
  ): Promise<void> {
    for (const door of doors) {
      expect(door.roles).toEqual(roles);
      expectMarkers(door, markersPresent);
    }
  }

  it("withholds the prompt and the task from a runner, on every path", async () => {
    const pkg = await seedAgent({ orgId: ctx.orgId });
    const runId = await seedStoredRun(runner, pkg);

    await expectServed(
      [
        await page(runner, runId),
        await streamed(runner, runId),
        await followed(runner, ["runs:read", "agents:run"], runId),
      ],
      ["assistant", "step"],
      false,
    );
  });

  it("pages a runner's transcript without losing the entries behind the withheld ones", async () => {
    const pkg = await seedAgent({ orgId: ctx.orgId });
    const runId = await seedStoredRun(runner, pkg);

    const first = await app.request(`/api/runs/${runId}/transcript?limit=1`, {
      headers: authHeaders(runner),
    });
    const body = (await first.json()) as { data: PublicTranscriptEntry[]; hasMore: boolean };
    expect(served(body.data).roles).toEqual(["assistant"]);
    expect(body.hasMore).toBe(true);
    const next = await app.request(
      `/api/runs/${runId}/transcript?limit=1&after=${body.data[0]!.id}`,
      { headers: authHeaders(runner) },
    );
    expect(served(((await next.json()) as { data: PublicTranscriptEntry[] }).data).roles).toEqual([
      "step",
    ]);
  });

  it("serves the messages of one tool call, the filter kept on the next page's link", async () => {
    const pkg = await seedAgent({ orgId: ctx.orgId });
    const runId = await seedStoredRun(runner, pkg);
    await appendTranscriptEntries({ orgId: ctx.orgId }, { runId }, [
      {
        kind: "message",
        role: "assistant",
        parts: [
          { type: "reasoning", content: "hm", signature: "sig-SECRET" },
          {
            type: "tool_call",
            id: "call_1|fc_1",
            name: "docs__search",
            arguments: { q: "a" },
            signature: "call-sig-SECRET",
          },
        ],
        finish_reason: "tool_call",
      },
      { kind: "step", type: "log", level: "info", data: { message: "between" } },
      {
        kind: "message",
        role: "tool",
        parts: [
          { type: "tool_call_response", id: "call_1|fc_1", response: "found", is_error: false },
        ],
      },
    ]);
    const path = `/api/runs/${runId}/transcript`;
    type Page = { data: PublicTranscriptEntry[]; hasMore: boolean };
    const filter = `tool_call_id=${encodeURIComponent("call_1|fc_1")}`;

    const pages = await walkLinkPages<Page>(app, `${path}?${filter}&limit=1`, authHeaders(runner));
    expect(
      pages.map((p) => [p.data.map((e) => (e.kind === "message" ? e.role : e.type)), p.hasMore]),
    ).toEqual([
      [["assistant"], true],
      [["tool"], false],
    ]);
    expect(JSON.stringify(pages)).not.toContain("sig-SECRET");

    const read = async (query: string) => {
      const res = await app.request(`${path}?${query}`, { headers: authHeaders(runner) });
      expect(res.status).toBe(200);
      return ((await res.json()) as Page).data.length;
    };
    expect(await read("tool_call_id=call_none")).toBe(0);
    // Empty reads as absent, as `after` does.
    expect(await read("tool_call_id=")).toBe(5);
  });

  describe("a tool call over the reader's limit", () => {
    const args = { body: "a".repeat(5_000) };
    const response = { content: [{ type: "text", text: "r".repeat(90_000) }] };
    const cut = { __truncated: true, limit: DEFAULT_TOOL_RESULT_BYTE_LIMIT };
    const bounded = {
      arguments: { ...cut, bytes: JSON.stringify(args).length },
      // Still a result: the head of its text.
      response: {
        content: [{ type: "text", text: expect.stringMatching(/^r+…\(truncated, 90000 bytes\)$/) }],
      },
    };

    async function seedCall(reader: TestContext, pkg: { id: string }): Promise<string> {
      const { id: runId } = await seedRun({
        packageId: pkg.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: reader.user.id,
        status: "success",
      });
      await appendTranscriptEntries({ orgId: ctx.orgId }, { runId }, [
        {
          kind: "message",
          role: "assistant",
          parts: [
            { type: "text", content: "t".repeat(5_000) },
            { type: "tool_call", id: "call_1", name: "docs__write", arguments: args },
          ],
          finish_reason: "tool_call",
        },
        {
          kind: "message",
          role: "tool",
          parts: [{ type: "tool_call_response", id: "call_1", response, is_error: false }],
        },
        { kind: "step", type: "log", level: "info", data: { message: "l".repeat(5_000) } },
      ]);
      return runId;
    }

    const call = ({ json }: Served) => {
      const list = JSON.parse(json) as Array<{ parts?: Array<Record<string, unknown>> }>;
      const parts = list.flatMap((entry) => entry.parts ?? []);
      return {
        text: parts.find((part) => part.type === "text")?.content,
        arguments: parts.find((part) => part.type === "tool_call")?.arguments,
        response: parts.find((part) => part.type === "tool_call_response")?.response,
      };
    };

    it("is served bounded on every path, the rest of the entries as stored", async () => {
      const runId = await seedCall(operator, await seedAgent({ orgId: ctx.orgId }));
      for (const door of [
        await page(operator, runId),
        await streamed(operator, runId),
        await followed(operator, ["runs:read", "agents:read"], runId),
      ]) {
        expect(call(door)).toMatchObject({ text: "t".repeat(5_000), ...bounded });
        expect(JSON.parse(door.json).at(-1).data.message).toHaveLength(5_000);
      }
    });

    it("is served whole when it is named, to a reader given the run's messages alone", async () => {
      const agent = await seedAgent({ orgId: ctx.orgId });
      const system = await seedAgent({ id: "@system/agent-x", orgId: null, source: "system" });
      for (const [reader, pkg, expected] of [
        [operator, agent, { arguments: args, response }],
        [runner, agent, bounded],
        [operator, system, bounded],
      ] as const) {
        const named = await page(reader, await seedCall(reader, pkg), "?tool_call_id=call_1");
        expect(call(named)).toMatchObject(expected);
      }
    });
  });

  it("gives a reader of the agent's content everything", async () => {
    const pkg = await seedAgent({ orgId: ctx.orgId });
    const runId = await seedStoredRun(operator, pkg);

    await expectServed(
      [
        await page(operator, runId),
        await streamed(operator, runId),
        await followed(operator, ["runs:read", "agents:read"], runId),
      ],
      ["system", "user", "assistant", "step"],
      true,
    );
  });

  it("gives nobody a system agent's prompt or task, a reader of its content included", async () => {
    const pkg = await seedAgent({ id: "@system/agent-x", orgId: null, source: "system" });
    const mine = await seedStoredRun(operator, pkg);

    await expectServed(
      [
        await page(operator, mine),
        await streamed(operator, mine),
        await followed(operator, ["runs:read", "agents:read"], mine),
      ],
      ["assistant", "step"],
      false,
    );

    const theirs = await seedStoredRun(runner, pkg);
    await expectServed(
      [
        await page(runner, theirs),
        await streamed(runner, theirs),
        await followed(runner, ["runs:read", "agents:run"], theirs),
      ],
      ["assistant", "step"],
      false,
    );
  });

  it("leaves an inline run's prompt and task to its caller, whatever its role", async () => {
    const pkg = await seedAgent({ orgId: ctx.orgId, ephemeral: true });
    const runId = await seedStoredRun(runner, pkg);

    await expectServed(
      [
        await page(runner, runId),
        await streamed(runner, runId),
        await followed(runner, ["runs:read", "agents:run"], runId),
      ],
      ["system", "user", "assistant", "step"],
      true,
    );
  });

  it("serves an inline run's prompt and task to a reader of the space's runs who did not launch it", async () => {
    const pkg = await seedAgent({ orgId: ctx.orgId, ephemeral: true });
    const theirs = await seedStoredRun(runner, pkg);
    const supervisor = await memberHolding(ctx, ["runs:read", "runs:read-all"]);

    await expectServed(
      [
        await page(supervisor, theirs),
        await streamed(supervisor, theirs),
        await followed(supervisor, ["runs:read", "runs:read-all"], theirs),
      ],
      ["system", "user", "assistant", "step"],
      true,
    );
  });

  it("withholds a registered agent's prompt and task from that same reader", async () => {
    const pkg = await seedAgent({ orgId: ctx.orgId });
    const theirs = await seedStoredRun(runner, pkg);
    const supervisor = await memberHolding(ctx, ["runs:read", "runs:read-all"]);

    await expectServed(
      [
        await page(supervisor, theirs),
        await streamed(supervisor, theirs),
        await followed(supervisor, ["runs:read", "runs:read-all"], theirs),
      ],
      ["assistant", "step"],
      false,
    );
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
    for (const entry of entries) {
      await appendTranscriptEntries({ orgId: ctx.orgId }, { runId: run.id }, [entry]);
    }

    const received = served((await frames).map((f) => JSON.parse(f.data) as PublicTranscriptEntry));
    expect(received.roles).toEqual(["assistant", "step"]);
    expectMarkers(received, false);
  });
});
