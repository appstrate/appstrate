// SPDX-License-Identifier: Apache-2.0

/** The opening of a run read from the database, against `readOpening` on its whole transcript. */

import { beforeAll, describe, expect, it } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { runs } from "@appstrate/db/schema";
import type { SpaceScope } from "../../../src/lib/scope.ts";
import { openingAnswer, readOpening, storedOpening } from "../../../src/services/run-opening.ts";
import { appendTranscriptEntries } from "../../../src/services/state/transcript.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedTurn } from "../../helpers/conversation-fixtures.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { said } from "../../helpers/message-fixtures.ts";
import { rowsRead } from "../../helpers/query-plans.ts";
import { OPENINGS } from "../../helpers/run-openings.ts";
import { seedAgent, seedSpace } from "../../helpers/seed.ts";
import { runTranscript } from "../../helpers/transcript.ts";

describe("the stored opening of a run", () => {
  let ctx: TestContext;
  let scope: SpaceScope;
  /** Another organization, and another space of the same one. */
  let elsewhere: SpaceScope[];
  let agentId: string;

  // Never written again: every case adds a run of its own, beside those of the others.
  beforeAll(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "openings" });
    scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const other = await createTestContext({ orgSlug: "elsewhere" });
    const { id: spaceId } = await seedSpace({ orgId: ctx.orgId });
    elsewhere = [
      { orgId: other.orgId, spaceId: other.defaultSpaceId },
      { orgId: ctx.orgId, spaceId },
    ];
    agentId = `@${ctx.org.slug}/assistant`;
    await seedAgent({ id: agentId, orgId: ctx.orgId });
  });

  for (const [title, entries] of OPENINGS) {
    it(`is the same as its transcript says: ${title}`, async () => {
      const { id } = await seedTurn(ctx, agentId, { taskStored: false });
      await appendTranscriptEntries({ orgId: ctx.orgId }, { runId: id }, entries);
      const { answer, next } = readOpening(await runTranscript(id));

      const [stored] = await db
        .select({ opening: storedOpening })
        .from(runs)
        .where(eq(runs.id, id));
      expect(stored!.opening).toEqual({ answer, next });
      expect(await openingAnswer(scope, id)).toEqual(answer?.outcome);
      for (const there of elsewhere) expect(await openingAnswer(there, id)).toBeUndefined();
    });
  }

  it("loads two entries, however many come before and after them", async () => {
    const { id } = await seedTurn(ctx, agentId, { taskStored: false });
    const [, opening] = OPENINGS.find(([title]) => title === "results, an answer, then a message")!;
    const later = Array.from({ length: 200 }, () => said("assistant", "Working."));
    await appendTranscriptEntries({ orgId: ctx.orgId }, { runId: id }, [...opening, ...later]);
    // As the driver gives it, before it is read.
    const [loaded] = await db
      .select({ entries: sql`${storedOpening}` })
      .from(runs)
      .where(eq(runs.id, id));
    expect(loaded!.entries).toEqual(opening.slice(-2));
    const read = await rowsRead("transcript_entries", () => openingAnswer(scope, id));
    expect(read).toBeLessThan(later.length);
  });
});
