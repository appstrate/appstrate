// SPDX-License-Identifier: Apache-2.0

/**
 * Reading a conversation costs what the conversation holds, whatever the instance does: every message
 * sent or woken reads it whole, and its page is read on every opening.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { sql } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  listConversationEntries,
  listTranscriptEntries,
} from "../../../src/services/state/transcript.ts";
import { getTestApp } from "../../helpers/app.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import { truncateAll } from "../../helpers/db.ts";
import { seedConversation } from "../../helpers/message-fixtures.ts";
import { rowsRead } from "../../helpers/query-plans.ts";

const MESSAGES = 300;
const ELSEWHERE = 4000;

describe("the reads of a conversation on an instance that holds many", () => {
  let ctx: TestContext;
  let chatSessionId: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext();
    chatSessionId = await seedConversation(ctx);
    await db.execute(sql`INSERT INTO runs
        (id, org_id, space_id, user_id, status, message_session_id, previous_run_id)
      SELECT 'msg_' || n, ${ctx.orgId}::uuid, ${ctx.defaultSpaceId}, ${ctx.user.id}, 'success',
        ${chatSessionId}, CASE WHEN n > 1 THEN 'msg_' || n - 1 END
      FROM generate_series(1, ${MESSAGES}::int) n`);
    await db.execute(sql`UPDATE chat_sessions SET head_run_id = ${`msg_${MESSAGES}`}
      WHERE id = ${chatSessionId}`);
    await db.execute(sql`INSERT INTO runs (id, org_id, space_id, user_id, status)
      SELECT 'run_' || n, ${ctx.orgId}::uuid, ${ctx.defaultSpaceId}, ${ctx.user.id}, 'success'
      FROM generate_series(1, ${ELSEWHERE}::int) n`);
    await db.execute(sql`INSERT INTO transcript_entries
        (org_id, run_id, chat_session_id, turn_id, kind, entry)
      SELECT org_id, id, message_session_id, 'turn', 'step', '{"kind":"step","type":"log"}'
      FROM runs`);
  });

  it("gives a model its entries, and reads no other", async () => {
    const read = () =>
      listConversationEntries({ orgId: ctx.orgId }, { chatSessionId }, Number.MAX_SAFE_INTEGER);
    expect((await read()).entries).toHaveLength(MESSAGES);
    expect(await rowsRead("transcript_entries", read)).toBe(MESSAGES);
  });

  it("gives a page of it, and looks for the run it replies to among its own messages", async () => {
    const read = () =>
      listTranscriptEntries({ orgId: ctx.orgId }, { chatSessionId }, { limit: 2 * MESSAGES });
    expect(await read()).toHaveLength(MESSAGES);
    expect(await rowsRead("transcript_entries", read)).toBe(MESSAGES);
    // Its messages a few times over (its path, the run it replies to), and no run of elsewhere.
    expect(await rowsRead("runs", read)).toBeLessThan(ELSEWHERE);
  });

  it("gives its first entries without looking for them among those of long runs", async () => {
    // Few runs of many entries: what makes a walk of the whole table look cheap for a small page.
    await db.execute(sql`DELETE FROM runs WHERE id LIKE 'run_%' AND substr(id, 5)::int > 100`);
    await db.execute(sql`INSERT INTO transcript_entries (org_id, run_id, turn_id, kind, entry)
      SELECT org_id, id, 'turn', 'step', '{"kind":"step","type":"log"}'
      FROM runs, generate_series(1, 200) WHERE message_session_id IS NULL`);
    const LIMIT = 10;
    const read = () =>
      listTranscriptEntries({ orgId: ctx.orgId }, { chatSessionId }, { limit: LIMIT });
    expect(await read()).toHaveLength(LIMIT);
    expect(await rowsRead("transcript_entries", read)).toBe(LIMIT);

    // It replies to a run that goes on from two others: a page of each at most, beside its own.
    await db.execute(sql`UPDATE runs SET previous_run_id = CASE id
      WHEN 'msg_1' THEN 'run_3' WHEN 'run_3' THEN 'run_2' ELSE 'run_1' END
      WHERE id IN ('msg_1', 'run_3', 'run_2')`);
    expect(await read()).toHaveLength(LIMIT);
    expect(await rowsRead("transcript_entries", read)).toBeLessThanOrEqual(4 * LIMIT);
  });
});

describe("a page of the chat list, on an instance that holds many agent conversations", () => {
  it("reads the last message of each of its rows, and no other run", async () => {
    await truncateAll();
    const ctx = await createTestContext();
    const colleague = await memberContext(ctx, "admin");
    // One row in two is a colleague's, so that a page of the person's own is not a prefix of all.
    const person = sql`CASE WHEN n % 2 = 0 THEN ${ctx.user.id} ELSE ${colleague.user.id} END`;
    await db.execute(sql`INSERT INTO runs
        (id, org_id, space_id, user_id, status, run_number, started_at)
      SELECT 'run_' || n, ${ctx.orgId}::uuid, ${ctx.defaultSpaceId}, ${person}, 'success', n,
        now() - n * interval '1 minute'
      FROM generate_series(1, ${ELSEWHERE}::int) n`);
    await db.execute(sql`INSERT INTO chat_sessions
        (id, org_id, user_id, space_id, exchange_id, head_run_id, title, updated_at)
      SELECT 'chs_' || n, ${ctx.orgId}::uuid, ${person}, ${ctx.defaultSpaceId}, 'run_' || n,
        'run_' || n, 'Talk ' || n, now() - n * interval '1 minute'
      FROM generate_series(1, ${ELSEWHERE}::int) n`);
    const LIMIT = 20;
    const app = getTestApp();
    let page: { data: { title: string; runId: string }[] } = { data: [] };
    const read = async () => {
      const path = `/api/orgs/${ctx.orgId}/chat/sessions?limit=${LIMIT}&startingAfter=chs_${ELSEWHERE / 2}`;
      const res = await app.request(path, { headers: authHeaders(ctx) });
      page = (await res.json()) as typeof page;
    };
    await read();
    const first = ELSEWHERE / 2 + 2;
    expect(page.data.map(({ title, runId }) => ({ title, runId }))).toEqual(
      Array.from({ length: LIMIT }, (_, at) => first + 2 * at).map((n) => ({
        title: `Talk ${n}`,
        runId: `run_${n}`,
      })),
    );
    expect(await rowsRead("runs", read)).toBe(LIMIT);
    // The person's own rows, and nobody else's, give the order of the page.
    expect(await rowsRead("chat_sessions", read)).toBeLessThanOrEqual(ELSEWHERE / 2 + LIMIT);
  });
});
