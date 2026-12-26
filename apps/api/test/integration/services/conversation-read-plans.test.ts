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
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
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
});
