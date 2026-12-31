// SPDX-License-Identifier: Apache-2.0

/** What the run of a chat message records of what it was given: nothing (`runs_chat_message_not_copied`). */

import { beforeEach, describe, expect, it } from "bun:test";
import { expectDbViolation } from "../../helpers/assertions.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { truncateAll } from "../../helpers/db.ts";
import { seedConversation } from "../../helpers/message-fixtures.ts";
import { seedRun } from "../../helpers/seed.ts";

const GIVEN = {
  message: { message: { text: "Hello", files: [] }, messageAuthored: true },
  reportedHistory: { reportedHistory: [{ role: "user" as const, content: "Before" }] },
  contextFiles: { contextFiles: ["appfile://file_a"] },
};

describe("runs — the message of a conversation", () => {
  let ctx: TestContext;
  let messageSessionId: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "chatmessagerow" });
    messageSessionId = await seedConversation(ctx);
  });

  it.each(Object.entries(GIVEN))("is refused its %s, which another run holds", async (_, given) => {
    const run = {
      packageId: null,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
    };
    expect(await seedRun({ ...run, ...given })).toMatchObject(given);
    await expectDbViolation(
      seedRun({ ...run, ...given, messageSessionId }),
      /runs_chat_message_not_copied/,
    );
    await seedRun({ ...run, messageSessionId });
  });
});
