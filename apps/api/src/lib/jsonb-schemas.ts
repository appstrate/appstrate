// SPDX-License-Identifier: Apache-2.0

/**
 * Zod validators for the JSONB columns internal callers write as
 * `Record<string, unknown>`. The columns store data
 * produced by trusted services (run finalize, hooks, sinks), but lack of
 * structural enforcement at the write boundary means a single rogue caller
 * can poison the column with `Date` objects, functions, or oversized blobs
 * — all undetectable until a downstream read explodes.
 *
 * Each schema asserts JSON-safety + a soft byte cap on the JSON-stringified
 * payload. Callers `.parse()` to throw on invalid input (good for the create
 * / update boundaries) or `.safeParse()` to log-and-skip on the high-volume
 * log path.
 */

import { z } from "zod";
import { withByteCap } from "@appstrate/core/safe-json";
import { truncateToolResult } from "@appstrate/afps-runtime/runner";

const KB = 1024;

const jsonValueSchema: z.ZodType<unknown> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

/**
 * `package_schedules.input` — JSON input replayed into every triggered run — and
 * `org_package_settings.input_values`, the organization's default input values.
 */
export const inputValuesSchema = z
  .record(z.string(), jsonValueSchema)
  .superRefine(withByteCap(16 * KB));

/**
 * `space_packages.input_settings` — the agent's editor-set input
 * defaults (`values`) plus the input fields the editor froze (`locked`), as one
 * document. The wire pairs these as `values` / `locked_fields`; inside the
 * column the name `input_settings` already supplies the noun, so `locked` is
 * the member name here.
 *
 * Same 16 KB cap as {@link inputValuesSchema}, the sibling holding the very
 * same kind of payload — per-field values resolved against the agent's
 * `input.schema`. Neither member was otherwise bounded: `values` is pruned to
 * the schema's declared properties at the write route, but a declared string's
 * LENGTH is not, and `locked` is stored verbatim without being pruned at all.
 * The column is read on every run launch (`getPackageSettingsInForce`) and on
 * every agent-detail load, so a bloated row is paid for on the hot path, not
 * merely at rest.
 */
export const inputSettingsSchema = z
  .object({
    values: z.record(z.string(), jsonValueSchema),
    locked: z.array(z.string()),
  })
  .superRefine(withByteCap(16 * KB));

/**
 * `runs.result` — terminal payload persisted by `finalizeRun`. Closed shape:
 * `output` (runner-produced structured output) and nothing else. Unknown keys
 * are stripped and the byte cap bounds the row-sized JSONB column.
 *
 * This is the WRITE boundary only; the column itself is jsonb and whatever a
 * row already holds is read back verbatim without re-validation.
 */
export const runResultSchema = z
  .object({
    output: jsonValueSchema.optional(),
  })
  .superRefine(withByteCap(512 * KB));

/** Byte cap of one `run_logs.data` payload. */
const RUN_LOG_DATA_MAX_BYTES = 32 * KB;

/** `run_logs.data` — per-event payload (progress, result, system events). */
export const runLogDataSchema = z
  .record(z.string(), jsonValueSchema)
  .superRefine(withByteCap(RUN_LOG_DATA_MAX_BYTES));

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
}

/**
 * Fit a `run_logs.data` payload under {@link runLogDataSchema}'s cap instead of
 * losing it. A row over the cap keeps every key; its largest values are cut, in
 * turn, by the runner's own tool-result rule (`truncateToolResult`: a string
 * keeps its head and a `…(truncated, N bytes)` suffix, anything else becomes the
 * `{ __truncated, reason, bytes, limit, preview }` marker) until the row fits.
 * Keeping the keys keeps what a reader pairs and labels rows by (`tool`,
 * `toolCallId`, `isError`, `event`). Only a row that still cannot fit — thousands
 * of keys — becomes a single marker of the whole payload.
 *
 * Truncation, not refusal: this runs inside event ingestion, after the event's
 * sequence is claimed, where refusing would fail an otherwise valid event.
 *
 * Returns `data` itself when it fits. Throws what `JSON.stringify` throws (a
 * cycle, a bigint).
 */
export function boundRunLogData(data: Record<string, unknown>): Record<string, unknown> {
  // Replacing one value changes the serialised object by exactly that value's
  // difference, so the running total stays the payload's true size.
  let total = jsonBytes(data);
  if (total <= RUN_LOG_DATA_MAX_BYTES) return data;
  const bounded: Record<string, unknown> = { ...data };
  const bySize = Object.keys(bounded)
    .map((key) => ({ key, bytes: jsonBytes(bounded[key]) }))
    .sort((a, b) => b.bytes - a.bytes);
  for (const entry of bySize) {
    if (total <= RUN_LOG_DATA_MAX_BYTES) return bounded;
    const cut = truncateToolResult(bounded[entry.key]);
    total -= entry.bytes - jsonBytes(cut);
    bounded[entry.key] = cut;
  }
  if (total <= RUN_LOG_DATA_MAX_BYTES) return bounded;
  return truncateToolResult(data, RUN_LOG_DATA_MAX_BYTES) as Record<string, unknown>;
}

/**
 * `package_persistence.content` — checkpoint / pinned-slot / memory
 * payload. Memories may be a plain string (the AFPS `note` tool path);
 * checkpoints + pinned slots are typically structured objects / arrays.
 * Validated as any JSON-safe value capped at 64 KB per row — large
 * enough for rich agent state, small enough that a runaway writer
 * cannot single-handedly poison a workspace.
 */
export const packagePersistenceContentSchema = jsonValueSchema.superRefine(withByteCap(64 * KB));
