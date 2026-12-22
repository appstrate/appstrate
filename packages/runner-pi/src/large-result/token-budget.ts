// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

import { deriveResponseReserveTokens } from "@appstrate/core/token-budget";

/** Anthropic's ratio for offline estimates of English text. */
const CHARS_PER_TOKEN = 3.5;

/** The most tokens one result takes inline, whatever the loop has left. */
export const INLINE_CAP_TOKENS = 8_000;
export const INLINE_CAP_CHARS = INLINE_CAP_TOKENS * CHARS_PER_TOKEN;

/**
 * The most tokens a loop's results take inline together: parallel calls of one turn, each under
 * the inline cap, would otherwise fill the window before the turn ends and Pi can compact.
 */
export const LOOP_BUDGET_TOKENS = 100_000;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/** The tokens of one loop's tool results, all tools together. A spilled result counts for none. */
export class TokenBudget {
  /** {@link LOOP_BUDGET_TOKENS}, or what a smaller window leaves beside the model's reply. */
  readonly ceilingTokens: number;
  private consumed = 0;

  constructor(model: { contextWindowTokens?: number; reserveTokens?: number } = {}) {
    const { contextWindowTokens: window, reserveTokens } = model;
    this.ceilingTokens =
      window === undefined
        ? LOOP_BUDGET_TOKENS
        : Math.min(LOOP_BUDGET_TOKENS, window - deriveResponseReserveTokens(window, reserveTokens));
  }

  consumedTokens(): number {
    return this.consumed;
  }

  /** Whether `tokens` fit inline; recorded when they do. */
  tryReserve(tokens: number): boolean {
    if (tokens > INLINE_CAP_TOKENS || this.consumed + tokens > this.ceilingTokens) return false;
    this.consumed += tokens;
    return true;
  }

  /** Records tokens delivered without {@link tryReserve}'s consent (a cut text, a tiny one). */
  record(tokens: number): void {
    this.consumed += tokens;
  }
}
