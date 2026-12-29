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
import { seedAgent } from "../../helpers/seed.ts";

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

describe("a page of runs, on an instance that names many conversations", () => {
  it("reads the names of its own exchanges, and no other", async () => {
    await truncateAll();
    const ctx = await createTestContext();
    await db.execute(sql`INSERT INTO runs (id, org_id, space_id, user_id, status, started_at)
      SELECT 'run_' || n, ${ctx.orgId}::uuid, ${ctx.defaultSpaceId}, ${ctx.user.id}, 'success',
        now() - n * interval '1 minute'
      FROM generate_series(1, ${ELSEWHERE}::int) n`);
    await db.execute(sql`INSERT INTO runs
        (id, org_id, space_id, user_id, status, started_at, previous_run_id, conversation_id)
      SELECT 'reply_' || n, ${ctx.orgId}::uuid, ${ctx.defaultSpaceId}, ${ctx.user.id}, 'success',
        now() - n * interval '1 minute', 'run_' || n, 'run_' || n
      FROM generate_series(1, ${ELSEWHERE}::int) n`);
    await db.execute(sql`INSERT INTO chat_sessions (id, org_id, user_id, space_id, exchange_id, title)
      SELECT 'chs_' || n, ${ctx.orgId}::uuid, ${ctx.user.id}, ${ctx.defaultSpaceId}, 'run_' || n,
        'Exchange ' || n
      FROM generate_series(1, ${ELSEWHERE}::int) n`);
    const LIMIT = 20;
    const app = getTestApp();
    let page: { data: { conversation: { title: string } }[] } = { data: [] };
    const read = async () => {
      const path = `/api/runs?limit=${2 * LIMIT}&fields=status,conversation`;
      const res = await app.request(path, { headers: authHeaders(ctx) });
      page = (await res.json()) as typeof page;
    };
    await read();
    expect(page.data.map((run) => run.conversation.title)).toEqual(
      Array.from({ length: 2 * LIMIT }, (_, n) => `Exchange ${Math.floor(n / 2) + 1}`),
    );
    expect(await rowsRead("chat_sessions", read)).toBe(LIMIT);

    // Searched, each name is looked at a few times over (the page, its fold, the total), never once
    // for each run.
    for (const query of ["q=exchange+39", "q=exchange+39&fold=conversation"]) {
      const search = async () => {
        const res = await app.request(`/api/runs?limit=${LIMIT}&fields=status&${query}`, {
          headers: authHeaders(ctx),
        });
        const { total } = (await res.json()) as { total: number };
        // 39, 390 to 399, 3900 to 3999.
        expect(total).toBe(query.includes("fold") ? 111 : 222);
      };
      expect(await rowsRead("chat_sessions", search)).toBeLessThanOrEqual(3 * ELSEWHERE);
    }
  });
});

describe("an agent's conversations, on an instance where another agent holds many", () => {
  it("reads the runs of that agent and the names of its page, and no other", async () => {
    await truncateAll();
    const ctx = await createTestContext();
    const [agent, other] = await Promise.all(
      ["agent", "other"].map((name) =>
        seedAgent({ id: `@plans/${name}`, orgId: ctx.orgId, homeSpaceId: ctx.defaultSpaceId }),
      ),
    );
    const HELD = 40;
    const TURNS = 2;
    // Under some ten thousand, one read of every reply of the space costs less than a look-up for
    // each run of the agent, and is what the planner does.
    const EXCHANGES = 4 * ELSEWHERE;
    await db.execute(sql`INSERT INTO runs (id, org_id, space_id, user_id, package_id, status,
        run_number, started_at, previous_run_id, conversation_id)
      SELECT 'run_' || n || '_' || turn, ${ctx.orgId}::uuid, ${ctx.defaultSpaceId}, ${ctx.user.id},
        CASE WHEN n % ${EXCHANGES / HELD}::int = 0 THEN ${agent!.id} ELSE ${other!.id} END, 'success',
        n * ${TURNS}::int + turn, now() - n * interval '1 minute' + turn * interval '1 second',
        CASE WHEN turn > 1 THEN 'run_' || n || '_1' END,
        CASE WHEN turn > 1 THEN 'run_' || n || '_1' END
      FROM generate_series(1, ${EXCHANGES}::int) n, generate_series(1, ${TURNS}::int) turn`);
    await db.execute(sql`INSERT INTO chat_sessions (id, org_id, user_id, space_id, exchange_id, title)
      SELECT 'chs_' || n, ${ctx.orgId}::uuid, ${ctx.user.id}, ${ctx.defaultSpaceId},
        'run_' || n || '_1', 'Exchange ' || n
      FROM generate_series(1, ${EXCHANGES}::int) n`);
    const LIMIT = 25;
    // The reader's own, then « Tous ».
    for (const user of ["&user=me", ""]) {
      const read = async () => {
        const query = `packageId=${agent!.id}&fold=conversation&in_conversation=true${user}`;
        const res = await getTestApp().request(`/api/runs?${query}&limit=${LIMIT}`, {
          headers: authHeaders(ctx),
        });
        const page = (await res.json()) as {
          data: { conversation: { title: string } }[];
          total: number;
        };
        expect(page.total).toBe(HELD);
        expect(page.data.map((run) => run.conversation.title)).toEqual(
          Array.from({ length: LIMIT }, (_, at) => `Exchange ${((at + 1) * EXCHANGES) / HELD}`),
        );
      };
      await read();
      expect(await rowsRead("chat_sessions", read)).toBe(LIMIT);
      // The agent's runs a few times over (the total, the page, its fold, what each line adds up to).
      expect(await rowsRead("runs", read)).toBeLessThanOrEqual(10 * HELD * TURNS);
    }
  });
});

describe("a page of the chat list, on an instance that names many conversations", () => {
  it("reads the runs of its own exchanges, and no other", async () => {
    await truncateAll();
    const ctx = await createTestContext();
    const colleague = await memberContext(ctx, "admin");
    const TURNS = 3;
    // One row in two is a colleague's, so that a page of the person's own is not a prefix of all.
    const person = sql`CASE WHEN n % 2 = 0 THEN ${ctx.user.id} ELSE ${colleague.user.id} END`;
    await db.execute(sql`INSERT INTO runs
        (id, org_id, space_id, user_id, status, run_number, started_at, previous_run_id, conversation_id)
      SELECT 'run_' || n || '_' || turn, ${ctx.orgId}::uuid, ${ctx.defaultSpaceId}, ${person},
        'success', n * ${TURNS}::int + turn, now() - n * interval '1 minute' + turn * interval '1 second',
        CASE WHEN turn > 1 THEN 'run_' || n || '_1' END,
        CASE WHEN turn > 1 THEN 'run_' || n || '_1' END
      FROM generate_series(1, ${ELSEWHERE}::int) n, generate_series(1, ${TURNS}::int) turn`);
    await db.execute(sql`INSERT INTO chat_sessions
        (id, org_id, user_id, space_id, exchange_id, title, updated_at)
      SELECT 'chs_' || n, ${ctx.orgId}::uuid, ${person}, ${ctx.defaultSpaceId}, 'run_' || n || '_1',
        'Exchange ' || n, now() - n * interval '1 minute'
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
        title: `Exchange ${n}`,
        runId: `run_${n}_${TURNS}`,
      })),
    );
    expect(await rowsRead("runs", read)).toBe(LIMIT * TURNS);
    // The person's own rows, and nobody else's, give the order of the page.
    expect(await rowsRead("chat_sessions", read)).toBeLessThanOrEqual(ELSEWHERE / 2 + LIMIT);
  });
});
