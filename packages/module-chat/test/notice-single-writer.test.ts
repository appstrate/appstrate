// SPDX-License-Identifier: Apache-2.0

/**
 * Chat persistence has two writers, and a turn owns its conversation for its
 * whole life. The second writer (`persistNotices`, telling a conversation its
 * ended runs) must therefore refuse while `chat_sessions.active_stream_id`
 * is set — and refuse ATOMICALLY: a notice chained onto a turn's user entry would mark unread a
 * session its owner is watching.
 *
 * The guard has two halves: it exists at all (here), and it is the SAME statement as the write,
 * so nothing fits in the gap (`run-reconcile.test.ts`, on external PostgreSQL: two transactions
 * need two real connections).
 *
 * A guard that cannot be raced is only half of the invariant, though: it still
 * answers whatever the session row says, and the TURN is what has to make that
 * row say the truth. `claimTurn` is the other half — it marks the session as
 * claimed BEFORE `storeUserEntry` writes the user entry, so the window in which
 * `active_stream_id IS NULL` is true of a turn already under way does not
 * exist. Asserting that needs no second connection, only a look at the row as
 * the message lands; see `installClaimProbe`.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { db, listenClient, toRows } from "@appstrate/db/client";
import { chatSessions, transcriptEntries } from "@appstrate/db/schema";
import { truncateAll } from "../../../apps/api/test/helpers/db.ts";
import { createTestContext, type TestContext } from "../../../apps/api/test/helpers/auth.ts";
import {
  persistNotices,
  recordAnswer,
  storeUserEntry,
  storeWakePrompt,
} from "../src/persistence.ts";
import type { UserEntryBody } from "../src/user-entry.ts";
import { claimTurn } from "../src/chat-stream.ts";
import { setActiveStream, STALE_MARKER_MIN_AGE_MS, type TurnScope } from "../src/turn-claim.ts";
import { transcriptService } from "./transcript-service.ts";

import { NO_SKILL_STATUS, UNLIMITED_SCOPE } from "./turn-claim.ts";

let ctx: TestContext;

const NOTICE = {
  spaceId: "spc_1",
  packageId: "@acme/writer",
  status: "success",
  files: [{ id: "file_report001", name: "report.html", size: 1 }],
};

/** Posts the notice of `runId`, whose turn is `run_notice_<runId>`. */
const noticeOf = async (sessionId: string, runId: string, orgId = ctx.orgId) => {
  const noticesOf = async () => [{ ...NOTICE, runId }];
  return (await persistNotices({ transcript: transcriptService, sessionId, orgId, noticesOf })) > 0;
};

const userEntry = (text: string): UserEntryBody => ({
  kind: "message",
  role: "user",
  parts: [{ type: "text", content: text }],
});

const storeUser = (sessionId: string, turnId: string, text: string) =>
  storeUserEntry(transcriptService, {
    orgId: ctx.orgId,
    sessionId,
    turnId,
    entry: userEntry(text),
    choices: {},
  });

async function createSession(): Promise<string> {
  const id = `chs_${crypto.randomUUID().replace(/-/g, "")}`;
  await db.insert(chatSessions).values({
    id,
    orgId: ctx.orgId,
    userId: ctx.user.id,
    title: null,
    activeStreamId: null,
  });
  return id;
}

/**
 * Record, for every row that lands in `transcript_entries`, exactly what
 * `persistNotices`'s guard would have read at that instant.
 *
 * A BEFORE INSERT trigger is the only vantage point that sees the middle of a
 * turn's claim: the two writes are separate autocommit statements, so from
 * outside the only observable states are "neither happened" and "both did".
 * The recorded value IS the guard's input — `active_stream_id` on the session
 * the entry belongs to — so a NULL here is not a proxy for the defect, it is
 * the defect: a notice arriving at that moment would have been let through.
 */
async function installClaimProbe(): Promise<void> {
  await db.execute(
    sql`CREATE TABLE IF NOT EXISTS claim_probe (n serial PRIMARY KEY, active_stream_id text)`,
  );
  await db.execute(sql`
    CREATE OR REPLACE FUNCTION claim_probe_fn() RETURNS trigger AS $$
    BEGIN
      INSERT INTO claim_probe (active_stream_id)
      SELECT active_stream_id FROM chat_sessions WHERE id = NEW.chat_session_id;
      RETURN NEW;
    END $$ LANGUAGE plpgsql`);
  await db.execute(sql`DROP TRIGGER IF EXISTS claim_probe_trg ON transcript_entries`);
  await db.execute(sql`
    CREATE TRIGGER claim_probe_trg BEFORE INSERT ON transcript_entries
    FOR EACH ROW EXECUTE FUNCTION claim_probe_fn()`);
}

/** Everything the installer created — this DB outlives the test file. */
async function removeClaimProbe(): Promise<void> {
  await db.execute(sql`DROP TRIGGER IF EXISTS claim_probe_trg ON transcript_entries`);
  await db.execute(sql`DROP FUNCTION IF EXISTS claim_probe_fn()`);
  await db.execute(sql`DROP TABLE IF EXISTS claim_probe`);
}

/** What the probe saw, oldest first. */
async function probedStreamIds(): Promise<Array<string | null>> {
  const result = await db.execute(sql`SELECT active_stream_id FROM claim_probe ORDER BY n`);
  return toRows<{ active_stream_id: string | null }>(result).map((r) => r.active_stream_id);
}

/**
 * Collect `chat_session_update` payloads for one session.
 *
 * `notifySessionUpdate` is fire-and-forget by construction, so the signal lands
 * a tick or two after the write it announces — poll for it rather than
 * sleeping. `listenClient` has no unlisten, so the handler filters by session
 * id and every session id here is a fresh uuid.
 */
async function watchSessionSignals(sessionId: string): Promise<() => number> {
  let count = 0;
  await listenClient.listen("chat_session_update", (payload) => {
    const parsed = JSON.parse(payload) as { session_id?: string };
    if (parsed.session_id === sessionId) count += 1;
  });
  return () => count;
}

/** Wait until `at least` signals have landed, or fail with what did. */
async function expectSignals(seen: () => number, atLeast: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (seen() < atLeast && Date.now() < deadline) await Bun.sleep(10);
  expect(seen()).toBeGreaterThanOrEqual(atLeast);
}

async function turnIds(sessionId: string): Promise<string[]> {
  const rows = await db
    .select({ turnId: transcriptEntries.turnId })
    .from(transcriptEntries)
    .where(eq(transcriptEntries.chatSessionId, sessionId))
    .orderBy(transcriptEntries.id);
  return rows.map((r) => r.turnId);
}

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "noticeorg" });
});

async function activeStreamId(sessionId: string): Promise<string | null | undefined> {
  const [row] = await db
    .select({ activeStreamId: chatSessions.activeStreamId })
    .from(chatSessions)
    .where(eq(chatSessions.id, sessionId))
    .limit(1);
  return row?.activeStreamId;
}

describe("persistNotices single-writer guard", () => {
  it("writes into an idle session", async () => {
    // Control: the guard must not be a blanket refusal. Passes before and after.
    const sessionId = await createSession();
    const posted = await noticeOf(sessionId, "idle");
    expect(posted).toBe(true);
    expect(await turnIds(sessionId)).toEqual(["run_notice_idle"]);
  });

  it("closes the notice's turn, so no reader takes the conversation for open", async () => {
    const sessionId = await createSession();
    expect(await noticeOf(sessionId, "closed")).toBe(true);
    expect(await noticeOf(sessionId, "closed_next")).toBe(true);
    const entries = await transcriptService.list(ctx.orgId, sessionId, { limit: 100 });
    expect(entries.map((e) => (e.kind === "step" ? e.type : e.role))).toEqual([
      "turn_end",
      "turn_end",
    ]);
    expect(entries[0]).toMatchObject({
      data: { finish_reason: "stop", run_notice: { ...NOTICE, runId: "closed" } },
    });
    expect(await turnIds(sessionId)).toEqual(["run_notice_closed", "run_notice_closed_next"]);
  });

  describe("a marker whose process is gone", () => {
    const staleMarker = async (sessionId: string) => {
      await db
        .update(chatSessions)
        .set({
          activeStreamId: "strm_dead",
          updatedAt: new Date(Date.now() - STALE_MARKER_MIN_AGE_MS - 1_000),
        })
        .where(eq(chatSessions.id, sessionId));
    };

    it("is cleared by the notice that lands over it", async () => {
      const sessionId = await createSession();
      await staleMarker(sessionId);
      expect(await noticeOf(sessionId, "stale")).toBe(true);
      expect(await activeStreamId(sessionId)).toBeNull();
    });

    it("is cleared by an answer write, and a live marker is kept", async () => {
      const sessionId = await createSession();
      await staleMarker(sessionId);
      await recordAnswer(sessionId, 1);
      expect(await activeStreamId(sessionId)).toBeNull();

      await claimTurn(sessionId, "strm_live", UNLIMITED_SCOPE, NO_SKILL_STATUS);
      await recordAnswer(sessionId, 2);
      expect(await activeStreamId(sessionId)).toBe("strm_live");
    });
  });

  it("refuses while a turn owns the session", async () => {
    const sessionId = await createSession();
    await setActiveStream(sessionId, "strm_live", UNLIMITED_SCOPE, NO_SKILL_STATUS);

    const posted = await noticeOf(sessionId, "live");

    expect(posted).toBe(false);
    expect(await turnIds(sessionId)).toEqual([]);
  });

  it("stores a woken turn's prompt only while that turn holds the session", async () => {
    const sessionId = await createSession();
    const store = (turnId: string) =>
      storeWakePrompt({
        transcript: transcriptService,
        sessionId,
        orgId: ctx.orgId,
        turnId,
        prompt: { kind: "step", type: "reprompt", level: "info", data: { text: "ended" } },
      });
    expect(await store("strm_a")).toBeUndefined();
    await claimTurn(sessionId, "strm_b", UNLIMITED_SCOPE, NO_SKILL_STATUS);
    expect(await store("strm_a")).toBeUndefined();
    expect(await turnIds(sessionId)).toEqual([]);
    const seen = await watchSessionSignals(sessionId);
    expect(await store("strm_b")).toBeNumber();
    expect(await turnIds(sessionId)).toEqual(["strm_b"]);
    // The conversation reads as generating from here: its owner's pages are told.
    await expectSignals(seen, 1);
  });

  it("a turn claims the session BEFORE its user entry exists", async () => {
    // The window the guard cannot see. `persistNotices` is atomic against a turn
    // that has ALREADY claimed the session; it is powerless against a turn that
    // has stored its user entry and not claimed yet, because at that instant
    // the column truthfully says NULL. Closing that is the turn's job.
    const sessionId = await createSession();
    await installClaimProbe();
    try {
      await claimTurn(sessionId, "strm_claim", UNLIMITED_SCOPE, NO_SKILL_STATUS);
      await storeUser(sessionId, "strm_claim", "bonjour");
      // Exactly one entry landed, and the session was already claimed when it
      // did. With the write ordered first this reads `[null]`: a notice
      // committing in that gap lands between the user entry and the
      // assistant answer, and marks unread a session its owner is watching.
      expect(await probedStreamIds()).toEqual(["strm_claim"]);
    } finally {
      await removeClaimProbe();
    }
  });

  it("refuses the claim when the conversation's scope moved since the turn read it", async () => {
    // The turn's spaces and bearer are computed from the scope it read; the limit PATCH is
    // refused only once a marker is set. A limit set in between must refuse the turn, not let
    // it act across spaces the conversation no longer allows.
    const sessionId = await createSession();
    await db
      .update(chatSessions)
      .set({ spaceId: ctx.defaultSpaceId, restricted: true })
      .where(eq(chatSessions.id, sessionId));
    const claim = (scope: TurnScope) => claimTurn(sessionId, "strm_scope", scope, NO_SKILL_STATUS);

    for (const read of [{ ...UNLIMITED_SCOPE, spaceId: ctx.defaultSpaceId }, UNLIMITED_SCOPE]) {
      await expect(claim(read)).rejects.toMatchObject({
        status: 409,
        code: "chat_turn_scope_changed",
      });
    }
    const [row] = await db
      .select({ activeStreamId: chatSessions.activeStreamId })
      .from(chatSessions)
      .where(eq(chatSessions.id, sessionId));
    expect(row?.activeStreamId).toBeNull();
    expect(await turnIds(sessionId)).toEqual([]);

    // The scope as stored: claimed.
    await claim({ spaceId: ctx.defaultSpaceId, restricted: true });
    expect(await activeStreamId(sessionId)).toBe("strm_scope");
  });

  it("refuses the claim when only the origin space moved", async () => {
    // The limit as read, the origin space not: the default of a request naming no space moved.
    const sessionId = await createSession();
    await db
      .update(chatSessions)
      .set({ spaceId: ctx.defaultSpaceId, restricted: false })
      .where(eq(chatSessions.id, sessionId));
    await expect(
      claimTurn(sessionId, "strm_origin", UNLIMITED_SCOPE, NO_SKILL_STATUS),
    ).rejects.toMatchObject({
      status: 409,
      code: "chat_turn_scope_changed",
    });
    expect(await activeStreamId(sessionId)).toBeNull();
  });

  it("claims though the skill settings moved since the turn read them, writing no verdict for a dropped pin", async () => {
    // The skills PATCH is allowed while a turn starts: the turn runs on what it read, and the
    // next one reads the PATCH. A verdict keyed by a pin the row no longer holds is not written.
    const sessionId = await createSession();
    await db
      .update(chatSessions)
      .set({ pinnedSkills: ["@acme/b"], skillDiscovery: false })
      .where(eq(chatSessions.id, sessionId));
    const verdicts = { "@acme/a": { status: "injected" as const, chars: 12 } };
    await claimTurn(sessionId, "strm_moved", UNLIMITED_SCOPE, verdicts);
    expect(await activeStreamId(sessionId)).toBe("strm_moved");
    const [row] = await db
      .select({ pinnedSkills: chatSessions.pinnedSkills, skillStatus: chatSessions.skillStatus })
      .from(chatSessions)
      .where(eq(chatSessions.id, sessionId));
    expect(row).toEqual({ pinnedSkills: ["@acme/b"], skillStatus: {} });
  });

  it("takes over a stale marker, whose producer is gone", async () => {
    const sessionId = await createSession();
    await claimTurn(sessionId, "strm_dead", UNLIMITED_SCOPE, NO_SKILL_STATUS);
    await db
      .update(chatSessions)
      .set({ updatedAt: new Date(Date.now() - STALE_MARKER_MIN_AGE_MS - 1_000) })
      .where(eq(chatSessions.id, sessionId));
    await claimTurn(sessionId, "strm_next", UNLIMITED_SCOPE, NO_SKILL_STATUS);
    expect(await activeStreamId(sessionId)).toBe("strm_next");
  });

  it("still signals the owner after a write commits", async () => {
    // `persistNotices` raises the signal after its transaction returns, not from
    // inside it (the `pg_notify` rides the pooled `db`, a different connection,
    // so raised inside it would autocommit before the notice row: the SSE fan-out
    // would fire and the client refetch a transcript without the notice). The ordering itself
    // needs two real backends to observe; what this pins is that both writers
    // fire at all.
    const sessionId = await createSession();
    const seen = await watchSessionSignals(sessionId);

    await storeUser(sessionId, "strm_signal", "bonjour");
    await expectSignals(seen, 1);

    expect(await noticeOf(sessionId, "signal")).toBe(true);
    await expectSignals(seen, 2);
  });

  it("refuses to write into another tenant's session", async () => {
    const sessionId = await createSession();
    const posted = await noticeOf(sessionId, "foreign", crypto.randomUUID());
    expect(posted).toBe(false);
    expect(await turnIds(sessionId)).toEqual([]);
  });
});
