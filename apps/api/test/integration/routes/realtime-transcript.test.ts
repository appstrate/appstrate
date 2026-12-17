// SPDX-License-Identifier: Apache-2.0

/**
 * `GET /api/realtime/transcript` — one owner's transcript as a stream: its stored entries after
 * the resume point, the message in progress, then what is stored and streamed live. And
 * `GET /api/runs/{id}/transcript`, the page the same entries are read through.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { createNotifyTriggers } from "@appstrate/db/notify";
import { chatSessions } from "@appstrate/db/schema";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import { seedAgent, seedEndUser, seedRun, seedSpace } from "../../helpers/seed.ts";
import { collectSSEEvents } from "../../helpers/sse.ts";
import { dropNotifyTriggers } from "../../helpers/notify-triggers.ts";
import { initRealtime } from "../../../src/services/realtime.ts";
import { appendTranscriptEntry } from "../../../src/services/state/transcript.ts";
import { openTranscriptLive } from "../../../src/services/transcript-live.ts";

const app = getTestApp();

const wait = (ms = 200) => new Promise((resolve) => setTimeout(resolve, ms));

const say = (content: string): TranscriptEntryBody => ({
  kind: "message",
  role: "assistant",
  parts: [{ type: "text", content }],
});

function stream(path: string, ctx: TestContext, headers: Record<string, string> = {}) {
  const separator = path.includes("?") ? "&" : "?";
  return app.request(`${path}${separator}orgId=${ctx.orgId}&spaceId=${ctx.defaultSpaceId}`, {
    headers: { Cookie: ctx.cookie, Accept: "text/event-stream", ...headers },
  });
}

describe("GET /api/realtime/transcript", () => {
  let ctx: TestContext;
  let agentId: string;
  let runId: string;

  const append = (entry: TranscriptEntryBody, id = runId) =>
    appendTranscriptEntry({ orgId: ctx.orgId }, { runId: id }, entry);

  beforeAll(async () => {
    await initRealtime();
    await createNotifyTriggers(db);
  });

  afterAll(async () => {
    await dropNotifyTriggers();
  });

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "transcript" });
    agentId = (await seedAgent({ orgId: ctx.orgId })).id;
    runId = (
      await seedRun({
        packageId: agentId,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
      })
    ).id;
  });

  describe("stored entries", () => {
    it("sends the entries after the resume point, each under its id, with no gap and no duplicate while more are stored", async () => {
      const first = await append(say("one"));
      await append(say("two"));
      await append(say("three"));

      const res = await stream(`/api/realtime/transcript?runId=${runId}&after=${first}`, ctx);
      expect(res.status).toBe(200);
      // Stored while the stream pages the stored ones and starts following the live ones.
      const writes = (async () => {
        for (let n = 4; n <= 8; n++) await append(say(String(n)));
      })();
      const frames = await collectSSEEvents(res.body!, 7, { ignoreEvents: ["ping"] });
      await writes;

      expect(frames.every((frame) => frame.event === "entry")).toBe(true);
      const ids = frames.map((frame) => Number(frame.id));
      expect(ids).toEqual([...ids].sort((a, b) => a - b));
      expect(new Set(ids).size).toBe(7);
      expect(ids[0]).toBeGreaterThan(first);
      const contents = frames.map(
        (frame) => (JSON.parse(frame.data) as { parts: [{ content: string }] }).parts[0].content,
      );
      expect(contents).toEqual(["two", "three", "4", "5", "6", "7", "8"]);
      // The frame carries the entry's position too.
      expect(JSON.parse(frames[0]!.data).id).toBe(frames[0]!.id);
    });

    it("resumes after the Last-Event-ID a reconnection sends, over ?after=", async () => {
      await append(say("one"));
      const second = await append(say("two"));
      await append(say("three"));

      const res = await stream(`/api/realtime/transcript?runId=${runId}&after=0`, ctx, {
        "Last-Event-ID": String(second),
      });
      const [frame] = await collectSSEEvents(res.body!, 1, { ignoreEvents: ["ping"] });
      expect(JSON.parse(frame!.data).parts[0].content).toBe("three");
    });

    it("refuses a resume point that is not an entry id", async () => {
      const res = await stream(`/api/realtime/transcript?runId=${runId}&after=abc`, ctx);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { param: string }).param).toBe("after");
    });

    it("refuses a request naming no owner, or both", async () => {
      expect((await stream(`/api/realtime/transcript`, ctx)).status).toBe(400);
      expect(
        (await stream(`/api/realtime/transcript?runId=${runId}&chat_session_id=chs_x`, ctx)).status,
      ).toBe(400);
    });

    it("sends no reasoning signature, stored or live", async () => {
      await append({
        kind: "message",
        role: "assistant",
        parts: [{ type: "reasoning", content: "hmm", signature: "sig-stored" }],
      });
      const res = await stream(`/api/realtime/transcript?runId=${runId}`, ctx);
      const live = (async () => {
        await wait();
        await append({
          kind: "message",
          role: "assistant",
          parts: [{ type: "reasoning", content: "hmm", signature: "sig-live" }],
        });
      })();
      const frames = await collectSSEEvents(res.body!, 2, { ignoreEvents: ["ping"] });
      await live;
      for (const frame of frames) {
        expect(frame.data).not.toContain("sig-");
        expect(JSON.parse(frame.data).parts).toEqual([{ type: "reasoning", content: "hmm" }]);
      }
    });
  });

  describe("the message in progress", () => {
    it("streams each delta, then the stored message and its settled frame, in that order", async () => {
      const res = await stream(`/api/realtime/transcript?runId=${runId}`, ctx);
      const frames = collectSSEEvents(res.body!, 4, { ignoreEvents: ["ping"] });
      await wait();

      const host = await openTranscriptLive({ runId }, runId);
      host.delta({ kind: "text", index: 0, delta: "Hel" });
      host.delta({ kind: "text", index: 0, delta: "lo" });
      const key = host.endMessage()!;
      await append(say("Hello"));
      host.settled(key);
      await host.close();

      const received = await frames;
      expect(received.map((frame) => frame.event)).toEqual(["delta", "delta", "entry", "settled"]);
      const deltas = received.slice(0, 2).map((frame) => JSON.parse(frame.data));
      expect(deltas.map((d) => [d.seq, d.delta])).toEqual([
        [1, "Hel"],
        [2, "lo"],
      ]);
      expect(deltas.every((d) => d.message === key && d.turn_id === runId)).toBe(true);
      // Delta and snapshot frames carry no id: only an entry is a resume point.
      expect(received[0]!.id).toBeUndefined();
      expect(JSON.parse(received[3]!.data)).toEqual({ turn_id: runId, message: key });
    });

    it("sends a late subscriber the message so far, then the next deltas", async () => {
      const host = await openTranscriptLive({ runId }, runId);
      host.delta({ kind: "reasoning", index: 0, delta: "thinking" });
      host.delta({ kind: "text", index: 1, delta: "Hi" });

      const res = await stream(`/api/realtime/transcript?runId=${runId}`, ctx);
      const frames = collectSSEEvents(res.body!, 2, { ignoreEvents: ["ping"] });
      await wait();
      host.delta({ kind: "text", index: 1, delta: " there" });

      const [partial, delta] = await frames;
      await host.close();
      expect(partial!.event).toBe("partial");
      expect(JSON.parse(partial!.data)).toMatchObject({
        turn_id: runId,
        seq: 2,
        parts: [
          { index: 0, type: "reasoning", content: "thinking" },
          { index: 1, type: "text", content: "Hi" },
        ],
      });
      expect(delta!.event).toBe("delta");
      expect(JSON.parse(delta!.data)).toMatchObject({ seq: 3, delta: " there" });
    });
  });

  describe("access to a run's transcript", () => {
    it("answers 404 for a run of another organization", async () => {
      const other = await createTestContext({ orgSlug: "elsewhere" });
      expect((await stream(`/api/realtime/transcript?runId=${runId}`, other)).status).toBe(404);
    });

    it("answers 404 for a run of another space", async () => {
      const space = await seedSpace({ orgId: ctx.orgId, name: "Other" });
      const elsewhere = await seedRun({
        packageId: agentId,
        orgId: ctx.orgId,
        spaceId: space.id,
        userId: ctx.user.id,
      });
      const res = await stream(`/api/realtime/transcript?runId=${elsewhere.id}`, ctx);
      expect(res.status).toBe(404);
    });

    it("answers 404 for another member's run, or an end-user's, to a caller who reads only their own", async () => {
      const operator = await memberContext(ctx, "member", "operator");
      const endUser = await seedEndUser({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
      const ofEndUser = await seedRun({
        packageId: agentId,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        endUserId: endUser.id,
      });
      const own = await seedRun({
        packageId: agentId,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: operator.user.id,
      });

      for (const id of [runId, ofEndUser.id]) {
        expect((await stream(`/api/realtime/transcript?runId=${id}`, operator)).status).toBe(404);
      }
      const res = await stream(`/api/realtime/transcript?runId=${own.id}`, operator);
      expect(res.status).toBe(200);
      await res.body!.cancel();
    });
  });

  describe("a conversation's transcript", () => {
    const sessionId = "chs_transcript_test";

    beforeEach(async () => {
      await db
        .insert(chatSessions)
        .values({ id: sessionId, orgId: ctx.orgId, userId: ctx.user.id });
    });

    it("streams the conversation's entries to its owner", async () => {
      await appendTranscriptEntry(
        { orgId: ctx.orgId },
        { chatSessionId: sessionId, turnId: "turn_1" },
        say("in the conversation"),
      );
      await append(say("in a run"));
      const res = await stream(`/api/realtime/transcript?chat_session_id=${sessionId}`, ctx);
      expect(res.status).toBe(200);
      const [frame] = await collectSSEEvents(res.body!, 1, { ignoreEvents: ["ping"] });
      expect(JSON.parse(frame!.data).parts[0].content).toBe("in the conversation");
    });

    it("sends a conversation's reasoning without its signature", async () => {
      await appendTranscriptEntry(
        { orgId: ctx.orgId },
        { chatSessionId: sessionId, turnId: "turn_1" },
        {
          kind: "message",
          role: "assistant",
          parts: [{ type: "reasoning", content: "hmm", signature: "sig-stored" }],
        },
      );
      const res = await stream(`/api/realtime/transcript?chat_session_id=${sessionId}`, ctx);
      expect(res.status).toBe(200);
      const [frame] = await collectSSEEvents(res.body!, 1, { ignoreEvents: ["ping"] });
      expect(frame!.data).not.toContain("sig-");
      expect(JSON.parse(frame!.data).parts).toEqual([{ type: "reasoning", content: "hmm" }]);
    });

    it("answers 404 to another member, and to an unknown conversation", async () => {
      const member = await memberContext(ctx, "admin", "admin");
      const theirs = await stream(`/api/realtime/transcript?chat_session_id=${sessionId}`, member);
      expect(theirs.status).toBe(404);
      const unknown = await stream(`/api/realtime/transcript?chat_session_id=chs_unknown`, ctx);
      expect(unknown.status).toBe(404);
    });
  });
});

describe("GET /api/runs/{id}/transcript", () => {
  let ctx: TestContext;
  let runId: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "transcriptpage" });
    const agent = await seedAgent({ orgId: ctx.orgId });
    runId = (
      await seedRun({
        packageId: agent.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
      })
    ).id;
  });

  const page = (query: string, as: TestContext = ctx) =>
    app.request(`/api/runs/${runId}/transcript${query}`, { headers: authHeaders(as) });

  it("pages the public entries in order, resuming after the last id", async () => {
    const ids: number[] = [];
    for (const content of ["a", "b", "c"]) {
      ids.push(await appendTranscriptEntry({ orgId: ctx.orgId }, { runId }, say(content)));
    }
    await appendTranscriptEntry(
      { orgId: ctx.orgId },
      { runId },
      {
        kind: "message",
        role: "assistant",
        parts: [{ type: "reasoning", content: "r", signature: "sig-page" }],
      },
    );

    const first = await page("?limit=2");
    expect(first.status).toBe(200);
    const body = (await first.json()) as { data: Array<{ id: string }>; hasMore: boolean };
    expect(body.data.map((e) => e.id)).toEqual([String(ids[0]), String(ids[1])]);
    expect(body.hasMore).toBe(true);
    expect(first.headers.get("Link")).toContain(`after=${ids[1]}`);

    const rest = await page(`?after=${ids[1]}`);
    const text = await rest.text();
    expect(text).not.toContain("sig-page");
    const tail = JSON.parse(text) as { data: Array<{ id: string }>; hasMore: boolean };
    expect(tail.data).toHaveLength(2);
    expect(tail.data[0]!.id).toBe(String(ids[2]));
    expect(tail.hasMore).toBe(false);
  });

  it("refuses an `after` that is not an entry id", async () => {
    const res = await page("?after=-1");
    expect(res.status).toBe(400);
    expect(((await res.json()) as { param: string }).param).toBe("after");
  });

  it("answers 404 for a run the caller may not read", async () => {
    const operator = await memberContext(ctx, "member", "operator");
    expect((await page("", operator)).status).toBe(404);
    const other = await createTestContext({ orgSlug: "transcriptother" });
    expect((await page("", other)).status).toBe(404);
  });
});
