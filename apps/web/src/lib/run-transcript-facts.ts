// SPDX-License-Identifier: Apache-2.0

/**
 * What a run's page reads off its transcript besides the Journal: the per-turn usage table, the
 * structured output it recorded, the runs it launched. Pure.
 */

import {
  runLaunchedStepDataSchema,
  type PublicTranscriptEntry,
  type RunLaunchedStepData,
} from "@appstrate/core/transcript";
import { platformToolName } from "@appstrate/core/integration";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import type { ToolCallItem, TranscriptItem } from "@appstrate/ui/transcript/rows";

/**
 * One assistant message with usage, in order. `contextTokens` is the prompt the provider saw
 * (input + cache read + cache write, output excluded).
 */
export interface RunTurnRow {
  index: number;
  contextTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** The wait from the request to the first token. Omitted when not observed. */
  timeToFirstTokenMs?: number;
  /** Omitted when the turn's start was not observed. */
  latencyMs?: number;
  /** The window `contextTokens` is a share of, when stated. Absent when unknown, never zero. */
  contextWindow?: number;
  /** {@link contextWindow} is a fallback: the model declared none. */
  contextWindowAssumed?: true;
}

export function runTurnRows(entries: readonly PublicTranscriptEntry[]): RunTurnRow[] {
  const rows: RunTurnRow[] = [];
  for (const entry of entries) {
    if (entry.kind !== "message" || entry.role !== "assistant" || !entry.usage) continue;
    const usage = entry.usage;
    const inputTokens = usage.input_tokens ?? 0;
    const cacheReadTokens = usage.cache_read_input_tokens ?? 0;
    const cacheWriteTokens = usage.cache_creation_input_tokens ?? 0;
    rows.push({
      index: rows.length + 1,
      contextTokens: inputTokens + cacheReadTokens + cacheWriteTokens,
      inputTokens,
      outputTokens: usage.output_tokens ?? 0,
      cacheReadTokens,
      cacheWriteTokens,
      ...(entry.time_to_first_token_ms !== undefined
        ? { timeToFirstTokenMs: entry.time_to_first_token_ms }
        : {}),
      ...(entry.latency_ms !== undefined ? { latencyMs: entry.latency_ms } : {}),
      ...(entry.context_window !== undefined ? { contextWindow: entry.context_window } : {}),
      ...(entry.context_window_assumed ? { contextWindowAssumed: true as const } : {}),
    });
  }
  return rows;
}

/** The structured output the run last recorded (its `output` step), or null. */
export function transcriptOutput(
  entries: readonly PublicTranscriptEntry[],
): Record<string, unknown> | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.kind !== "step" || entry.type !== "output") continue;
    const output = asRecordOrNull(asRecordOrNull(entry.data)?.output);
    if (output) return output;
  }
  return null;
}

/** The call that recorded {@link transcriptOutput}. */
export function transcriptOutputCall(items: readonly TranscriptItem[]): ToolCallItem | undefined {
  const calls = items.filter(
    (item): item is ToolCallItem =>
      item.kind === "tool" && item.name === "output" && !item.client && item.state === "success",
  );
  return calls[calls.length - 1];
}

const NATIVE_LAUNCH = platformToolName("start_run");

/** The runs a run launched, by where they went. */
export interface RunLaunches {
  /** How many went below it in its tree. */
  subRuns: number;
  /** The ids of those that are roots of trees of their own. */
  mcpRuns: string[];
}

/**
 * What the run launched, off the platform's record of each launch: the platform's own `start_run`
 * puts a run below it, the Appstrate MCP server's tools do not.
 */
export function runLaunches(entries: readonly PublicTranscriptEntry[]): RunLaunches {
  const nativeCalls = new Set<string>();
  const launches: RunLaunchedStepData[] = [];
  for (const entry of entries) {
    if (entry.kind === "message") {
      for (const part of entry.parts) {
        if (part.type === "tool_call" && part.name === NATIVE_LAUNCH) nativeCalls.add(part.id);
      }
    } else if (entry.type === "run_launched") {
      const launch = runLaunchedStepDataSchema.safeParse(entry.data);
      if (launch.success) launches.push(launch.data);
    }
  }
  const mcpRuns = launches
    .filter((launch) => !nativeCalls.has(launch.tool_call_id))
    .map((launch) => launch.runId);
  return { subRuns: launches.length - mcpRuns.length, mcpRuns };
}
