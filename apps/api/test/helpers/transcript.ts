// SPDX-License-Identifier: Apache-2.0

import { and, asc, eq, sql } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { transcriptEntries } from "@appstrate/db/schema";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";

/** The run's stored transcript rows, in append order. */
export function runTranscriptRows(runId: string) {
  return db
    .select()
    .from(transcriptEntries)
    .where(eq(transcriptEntries.runId, runId))
    .orderBy(asc(transcriptEntries.id));
}

/** The run's stored transcript entries, in append order. */
export async function runTranscript(runId: string): Promise<TranscriptEntryBody[]> {
  return (await runTranscriptRows(runId)).map((row) => row.entry);
}

/** A run's `warning` step, its `message` and `code` lifted out of `data`. */
export interface WarningStepRow {
  level: string;
  message: unknown;
  data: Record<string, unknown>;
}

/** The run's `warning` steps carrying `code`, in append order. */
export async function warningSteps(runId: string, code: string): Promise<WarningStepRow[]> {
  const rows = await db
    .select({ entry: transcriptEntries.entry })
    .from(transcriptEntries)
    .where(
      and(
        eq(transcriptEntries.runId, runId),
        sql`${transcriptEntries.entry} ->> 'type' = 'warning'`,
        sql`${transcriptEntries.entry} -> 'data' ->> 'code' = ${code}`,
      ),
    )
    .orderBy(asc(transcriptEntries.id));
  return rows.flatMap(({ entry }) => {
    if (entry.kind !== "step") return [];
    const data = Object.fromEntries(
      Object.entries(entry.data).filter(([key]) => key !== "message" && key !== "code"),
    );
    return [{ level: entry.level, message: entry.data.message, data }];
  });
}
