// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0079` against the test database: every chat message that ended on a question to the
 * person has the status that says so, whether they answered it since, and nothing else is written.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { asc } from "drizzle-orm";
import { runs } from "@appstrate/db/schema";
import type { RunStatus } from "@appstrate/core/run-status";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { runQuestionMessages } from "../migration/0079-question-messages-input-required.ts";
import {
  assertNoPendingDataScripts,
  PENDING_DATA_SCRIPTS,
} from "../../apps/api/src/lib/boot-guards/pending-data-scripts.ts";
import { appendTranscriptEntries } from "../../apps/api/src/services/state/transcript.ts";
import { createTestContext, type TestContext } from "../../apps/api/test/helpers/auth.ts";
import { db, truncateAll } from "../../apps/api/test/helpers/db.ts";
import {
  askedCall,
  END,
  said,
  seedConversation,
  seedMessage,
} from "../../apps/api/test/helpers/message-fixtures.ts";
import { seedRun } from "../../apps/api/test/helpers/seed.ts";

const ENTRY = PENDING_DATA_SCRIPTS.find(
  (e) => e.script === "scripts/migration/0079-question-messages-input-required.ts",
)!;
const ASKING = [said("user", "Teach the client."), askedCall("call_1", { question: "Who?" }), END];
const response = (id: string): TranscriptEntryBody => ({
  kind: "message",
  role: "tool",
  parts: [
    {
      type: "tool_call_response",
      id,
      response: { content: [{ type: "text", text: "Sales" }] },
      is_error: false,
    },
  ],
});

const lines: string[] = [];
const run = (apply: boolean) => runQuestionMessages({ apply, out: (line) => lines.push(line) });
const stored = () => db.select().from(runs).orderBy(asc(runs.id));

describe("0079 — chat messages that ended on a question", () => {
  let ctx: TestContext;
  let open: string;
  let answered: string;

  /** One message in a conversation of its own. */
  const message = async (entries: TranscriptEntryBody[], status: RunStatus = "success") =>
    (await seedMessage(ctx, null, await seedConversation(ctx), { entries, status })).id;

  beforeEach(async () => {
    await truncateAll();
    lines.length = 0;
    ctx = await createTestContext({ orgSlug: "mig0079" });
    open = await message(ASKING);
    const conversation = await seedConversation(ctx);
    answered = (await seedMessage(ctx, null, conversation, { entries: ASKING })).id;
    await seedMessage(ctx, null, conversation, {
      entries: [response("call_1"), said("assistant", "Sales it is."), END],
    });
    // None of these ended on a question: it was stopped or failed on it, went on after it, or
    // asked nothing.
    await message(ASKING, "cancelled");
    await message(ASKING, "failed");
    await message([...ASKING.slice(0, 2), response("call_1"), said("assistant", "Done."), END]);
    await message([...ASKING.slice(0, 2), response("call_1"), END]);
    await message([said("user", "Hello"), said("assistant", "Hello."), END]);
    // A run that is no message.
    const other = await seedRun({
      packageId: null,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      status: "success",
    });
    await appendTranscriptEntries({ orgId: ctx.orgId }, { runId: other.id }, ASKING);
  });

  it("a dry run reports per organization and writes nothing, and the boot is refused", async () => {
    const before = await stored();
    expect(await run(false)).toEqual([{ orgId: ctx.orgId, messages: 2 }]);
    expect(lines.at(-1)).toContain("DRY RUN");
    expect(await stored()).toEqual(before);
    await expect(assertNoPendingDataScripts(null, [ENTRY])).rejects.toThrow(/: 2 pending/);
  });

  it("gives them their status, answered since or not, and nothing else; a second run writes nothing", async () => {
    const before = await stored();
    await run(true);
    expect(lines.at(-1)).toBe("0079: APPLIED — committed.");
    const after = await stored();
    expect(after).toEqual(
      before.map((row) =>
        row.id === open || row.id === answered ? { ...row, status: "input_required" } : row,
      ),
    );
    await assertNoPendingDataScripts(null, [ENTRY]);

    expect(await run(true)).toEqual([]);
    expect(await stored()).toEqual(after);
  });
});
