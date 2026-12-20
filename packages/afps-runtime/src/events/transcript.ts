// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

import type { RunEvent } from "@afps-spec/types";
import {
  transcriptEntryBodySchema,
  type TranscriptEntryBody,
  type TranscriptStepLevel,
  type TranscriptStepType,
} from "@appstrate/core/transcript";

/**
 * The run event carrying one settled transcript entry. The entry rides under `entry`, not spread
 * into the event: a step's own `type` would collide with the event's.
 */
export const TRANSCRIPT_ENTRY_EVENT = "appstrate.transcript.entry";

/** The {@link TRANSCRIPT_ENTRY_EVENT} of `runId` carrying `entry`. */
export function transcriptEntryEvent(
  runId: string,
  entry: TranscriptEntryBody,
  now: () => number = Date.now,
): RunEvent {
  return { type: TRANSCRIPT_ENTRY_EVENT, timestamp: now(), runId, entry };
}

/** The `step` entry of `type`. */
export function transcriptStep(
  type: TranscriptStepType,
  level: TranscriptStepLevel,
  data: Record<string, unknown>,
): Extract<TranscriptEntryBody, { kind: "step" }> {
  return { kind: "step", type, level, data };
}

export type TranscriptEntryRead =
  { ok: true; entry: TranscriptEntryBody } | { ok: false; error: string };

/**
 * The entry a {@link TRANSCRIPT_ENTRY_EVENT} carries, validated against the stored entry schema;
 * `null` for any other event.
 */
export function readTranscriptEntryEvent(event: RunEvent): TranscriptEntryRead | null {
  if (event.type !== TRANSCRIPT_ENTRY_EVENT) return null;
  const parsed = transcriptEntryBodySchema.safeParse(event.entry);
  if (parsed.success) return { ok: true, entry: parsed.data };
  return { ok: false, error: parsed.error.issues.map((issue) => issue.message).join("; ") };
}
