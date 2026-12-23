// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { estimateTokens } from "@appstrate/core/token-budget";
import {
  INLINE_CAP_TOKENS,
  TURN_BUDGET_TOKENS,
  TokenBudget,
} from "../../src/large-result/token-budget.ts";

/** A budget whose turn starts with `room` tokens left before the reserve. */
function budgetWithRoom(room: number): TokenBudget {
  const budget = new TokenBudget();
  budget.startTurn(room);
  return budget;
}

/** Reserves results of `tokens` each until one is refused, and answers how many fitted. */
function fill(budget: TokenBudget, tokens: number): number {
  let count = 0;
  while (budget.tryReserve(tokens)) count++;
  return count;
}

describe("TokenBudget", () => {
  it("reserves a result up to the inline cap, and records nothing for one over it", () => {
    const budget = budgetWithRoom(500_000);
    expect(budget.tryReserve(INLINE_CAP_TOKENS + 1)).toBe(false);
    expect(budget.turnTokens()).toBe(0);
    expect(budget.tryReserve(INLINE_CAP_TOKENS)).toBe(true);
    expect(budget.turnTokens()).toBe(INLINE_CAP_TOKENS);
  });

  it("refuses the result that would pass the turn's budget, and still takes one that fits", () => {
    const budget = budgetWithRoom(500_000);
    // 50 results of 30 KB (issue #390): 8 572 tokens each are over the cap, 7 500 are not.
    expect(budget.tryReserve(estimateTokens("x".repeat(30_000)))).toBe(false);
    expect(fill(budget, 7_500)).toBe(13);
    expect(budget.turnTokens()).toBe(97_500);
    expect(budget.tryReserve(TURN_BUDGET_TOKENS - 97_500)).toBe(true);
    expect(budget.tryReserve(1)).toBe(false);
  });

  it("counts what was delivered without its consent", () => {
    const budget = budgetWithRoom(500_000);
    budget.record(TURN_BUDGET_TOKENS - 10);
    expect(budget.tryReserve(11)).toBe(false);
    expect(budget.tryReserve(10)).toBe(true);
  });

  it("never refuses a loop whose context has room, whatever it has read since it started", () => {
    const budget = new TokenBudget();
    let held = 10_000;
    for (let turn = 0; turn < 150; turn++) {
      budget.startTurn(936_000 - held);
      expect(budget.tryReserve(5_000)).toBe(true);
      held += 5_000;
    }
  });

  it("stops at the result that uses up the room, and gives it back once the context shrinks", () => {
    const budget = budgetWithRoom(20_000);
    expect(fill(budget, 7_500)).toBe(3);
    expect(budget.roomTokens()).toBe(-2_500);

    // The next message still holds it all: no room at all.
    budget.startTurn(-2_600);
    expect(budget.tryReserve(1_000)).toBe(false);

    // Compacted.
    budget.startTurn(74_000);
    expect(fill(budget, 7_500)).toBe(10);
  });

  it("takes the result that uses up the room whole, and nothing after it", () => {
    const budget = budgetWithRoom(1);
    expect(budget.tryReserve(INLINE_CAP_TOKENS)).toBe(true);
    expect(budget.tryReserve(1)).toBe(false);
  });

  it("has no room before the session reported its context", () => {
    expect(new TokenBudget().tryReserve(1)).toBe(false);
  });
});
