// SPDX-License-Identifier: Apache-2.0

/** The turns of a conversation of runs, seeded as their launches and loops leave them. */

import type { InferSelectModel } from "drizzle-orm";
import type { runs } from "@appstrate/db/schema";
import type { TestContext } from "./auth.ts";
import { seedRun } from "./seed.ts";
import { appendTranscriptEntry } from "../../src/services/state/transcript.ts";

type RunRow = InferSelectModel<typeof runs>;

/** A finished run of `packageId` by the context's user, continuing `previous` if given. */
export async function seedTurn(
  ctx: TestContext,
  packageId: string,
  {
    previous,
    taskStored = true,
    ...overrides
  }: Partial<Parameters<typeof seedRun>[0]> & {
    previous?: Pick<RunRow, "id" | "conversationId">;
    /** Whether its transcript holds the message that launched it. */
    taskStored?: boolean;
  } = {},
): Promise<RunRow> {
  const run = await seedRun({
    packageId,
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    userId: ctx.user.id,
    status: "success",
    versionRef: "1.0.0",
    ...(previous
      ? {
          previousRunId: previous.id,
          conversationId: previous.conversationId ?? previous.id,
        }
      : {}),
    ...overrides,
  });
  if (taskStored) {
    await appendTranscriptEntry(
      { orgId: run.orgId },
      { runId: run.id },
      { kind: "message", role: "user", parts: [{ type: "text", content: `Task of ${run.id}` }] },
    );
  }
  return run;
}
