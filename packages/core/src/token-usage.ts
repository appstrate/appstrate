// Copyright 2025-2026 Appstrate
// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import { parseTokenUsage, type TokenUsage } from "@appstrate/afps-shared/token-usage";

export type { TokenUsage } from "@appstrate/afps-shared/token-usage";

/** {@link parseTokenUsage} as a Zod schema: fails where the snapshot is malformed. */
export const tokenUsageSchema = z.unknown().transform((raw, ctx): TokenUsage => {
  const { usage } = parseTokenUsage(raw);
  if (usage) return usage;
  ctx.addIssue({ code: "custom", message: "invalid token usage" });
  return z.NEVER;
});

/**
 * The single number that describes a {@link TokenUsage} record. Sums all four buckets, treating an
 * absent field as zero.
 *
 * It exists because `input_tokens` is NET of cache by construction: the
 * normalisation at the adapter boundary carves `cache_read` and
 * `cache_creation` back out of the provider's total prompt count (see
 * `docs/architecture/RUN_COST.md`). A two-bucket `input + output` sum
 * therefore under-reports — severely so — whenever prompt caching is active,
 * and silently disagrees with the cost figure, which prices all four.
 *
 * The result is a CUMULATIVE spend total across every turn of a run or
 * session, not a live gauge of the current context window: a cached prompt
 * re-read on ten turns contributes ten times. Do not present it as
 * "context used".
 */
export function totalTokens(usage: TokenUsage): number {
  return (
    (usage.input_tokens ?? 0) +
    (usage.output_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0)
  );
}
