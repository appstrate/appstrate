// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import {
  INLINE_CAP_TOKENS,
  LOOP_BUDGET_TOKENS,
  TokenBudget,
  estimateTokens,
} from "../../src/large-result/token-budget.ts";

/** Reserves results of `tokens` each until one is refused, and answers how many fitted. */
function fill(budget: TokenBudget, tokens: number): number {
  let count = 0;
  while (budget.tryReserve(tokens)) count++;
  return count;
}

describe("estimateTokens", () => {
  it("counts 3.5 UTF-16 code units a token, rounded up", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("a")).toBe(1);
    expect(estimateTokens("abcd")).toBe(2);
    expect(estimateTokens("x".repeat(350))).toBe(100);
    expect(estimateTokens("😀😀😀😀")).toBe(3);
  });
});

describe("TokenBudget", () => {
  it("reserves a result up to the inline cap, and records nothing for one over it", () => {
    const budget = new TokenBudget();
    expect(budget.tryReserve(INLINE_CAP_TOKENS + 1)).toBe(false);
    expect(budget.consumedTokens()).toBe(0);
    expect(budget.tryReserve(INLINE_CAP_TOKENS)).toBe(true);
    expect(budget.consumedTokens()).toBe(INLINE_CAP_TOKENS);
  });

  it("refuses the result that would pass the loop's budget, and still takes one that fits", () => {
    const budget = new TokenBudget();
    // 50 results of 30 KB (issue #390): 8 572 tokens each are over the cap, 7 500 are not.
    expect(budget.tryReserve(estimateTokens("x".repeat(30_000)))).toBe(false);
    expect(fill(budget, 7_500)).toBe(13);
    expect(budget.consumedTokens()).toBe(97_500);
    expect(budget.tryReserve(LOOP_BUDGET_TOKENS - 97_500)).toBe(true);
    expect(budget.tryReserve(1)).toBe(false);
  });

  it("counts what was delivered without its consent", () => {
    const budget = new TokenBudget();
    budget.record(LOOP_BUDGET_TOKENS - 10);
    expect(budget.tryReserve(11)).toBe(false);
    expect(budget.tryReserve(10)).toBe(true);
  });

  it("stops where a small window leaves only the model's reply (#464)", () => {
    // 128k window, 64k reserve: 64k tokens of results, under the loop's budget.
    const budget = new TokenBudget({ contextWindowTokens: 128_000, reserveTokens: 64_000 });
    expect(budget.ceilingTokens).toBe(64_000);
    expect(fill(budget, 7_500)).toBe(8);
    expect(budget.consumedTokens()).toBe(60_000);
  });

  it("derives the reserve when the model states none, or an impossible one", () => {
    // max(16 384, 20 % of the window), also when `max_output_tokens == context_window`.
    for (const reserveTokens of [undefined, 100_000]) {
      const budget = new TokenBudget({ contextWindowTokens: 100_000, reserveTokens });
      expect(budget.ceilingTokens).toBe(80_000);
    }
  });

  it("keeps the loop's budget on a large window", () => {
    const budget = new TokenBudget({ contextWindowTokens: 1_000_000, reserveTokens: 384_000 });
    expect(budget.ceilingTokens).toBe(LOOP_BUDGET_TOKENS);
  });
});
