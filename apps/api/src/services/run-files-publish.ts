// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * A file a run publishes (its `publish_file` tool, its end-of-run `outputs/` sweep), stored as a
 * durable file of the run's space by the loop this process hosts.
 */

import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { fileUri } from "@appstrate/core/file-uri";
import { conflict, notFound } from "../lib/errors.ts";
import { actorFromIds } from "../lib/actor.ts";
import { createFileFromStream } from "./files.ts";
import { getRunAttribution } from "./state/runs.ts";
import { recordAudit } from "./audit.ts";

export interface PublishingRun {
  id: string;
  orgId: string;
  spaceId: string;
}

/**
 * Only a live run publishes: a file arriving after finalize (or before the run started) has no
 * run state to attach to. Returns the run's producing package.
 */
export async function assertRunPublishes(runId: string): Promise<{ packageId: string | null }> {
  const [runRow] = await db
    .select({ status: runs.status, packageId: runs.packageId })
    .from(runs)
    .where(eq(runs.id, runId))
    .limit(1);
  if (!runRow) throw notFound(`run ${runId} not found`);
  if (runRow.status !== "running") {
    throw conflict("run_not_running", `run ${runId} is not running (status: ${runRow.status})`);
  }
  return { packageId: runRow.packageId };
}

/**
 * Streams `file` into the run's space (`createFileFromStream`: per-file cap, per-run budget, org
 * quota, dedup of an identical `(run, sha256, name)`), attributed to the run's creator and
 * end-user as the run row names them, never as the runner claims. A new file is audited; a
 * deduplicated replay is silent.
 */
export async function storeRunFile(
  run: PublishingRun,
  packageId: string | null,
  file: { name: string; mime: string; body: ReadableStream<Uint8Array> },
) {
  const attribution = await getRunAttribution(run.orgId, run.id);
  const { row, deduped } = await createFileFromStream(
    { orgId: run.orgId, spaceId: run.spaceId },
    run.id,
    { userId: attribution?.userId ?? null, endUserId: attribution?.endUserId ?? null },
    packageId,
    file,
  );
  // No request context (the run's own publish), so the direct-service `recordAudit`, attributed
  // to the run's actor.
  if (!deduped) {
    const actor = actorFromIds(attribution?.userId ?? null, attribution?.endUserId ?? null);
    await recordAudit({
      orgId: run.orgId,
      spaceId: run.spaceId,
      actorType: actor ? actor.type : "system",
      actorId: actor?.id ?? null,
      action: "file.published",
      resourceType: "file",
      resourceId: row.id,
      after: {
        name: row.name,
        size: row.size,
        mime: row.mime,
        runId: run.id,
      },
    });
  }
  return {
    deduped,
    file: {
      id: row.id,
      uri: fileUri(row.id),
      name: row.name,
      mime: row.mime,
      size: row.size,
      sha256: row.sha256,
    },
  };
}
