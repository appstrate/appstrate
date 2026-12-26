// SPDX-License-Identifier: Apache-2.0

/** Abandoning a run that asked: nobody will answer it, and it stops waiting. */

import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { QUESTION_ABANDONED } from "@appstrate/core/run-status";
import { emitEvent } from "../lib/modules/module-loader.ts";
import type { SpaceScope } from "../lib/scope.ts";
import { isInlineShadowPackageId } from "./inline-shadow-package.ts";
import { settleAskingRun, type AnswerDoor } from "./run-answer.ts";

/**
 * End the wait of `runId` with no run to answer it. It is the one status a run takes after its end:
 * what the run did, lasted and cost is what it was, so none of what closes a run is done again
 * (`finalizeRun`) but to tell of the status.
 */
export async function abandonRun(
  scope: SpaceScope,
  runId: string,
  door: AnswerDoor,
): Promise<void> {
  const abandoned = await db.transaction(async (tx) => {
    await settleAskingRun(tx, scope, runId, door);
    const [run] = await tx
      .update(runs)
      .set({ status: "cancelled", error: QUESTION_ABANDONED })
      .where(eq(runs.id, runId))
      .returning({ packageId: runs.packageId, duration: runs.duration });
    return run!;
  });
  void emitEvent("onRunStatusChange", {
    orgId: scope.orgId,
    spaceId: scope.spaceId,
    runId,
    packageId: abandoned.packageId,
    packageEphemeral: isInlineShadowPackageId(abandoned.packageId),
    status: "cancelled",
    ...(abandoned.duration === null ? {} : { duration: abandoned.duration }),
    extra: { error: QUESTION_ABANDONED },
  });
}
