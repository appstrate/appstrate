// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

import { CHARS_PER_TOKEN } from "@appstrate/core/token-budget";

/** The most tokens one result takes inline, whatever room the context has. */
export const INLINE_CAP_TOKENS = 8_000;
export const INLINE_CAP_CHARS = INLINE_CAP_TOKENS * CHARS_PER_TOKEN;

/**
 * The most tokens the results of one turn (the calls of one assistant message) take inline
 * together: Pi compacts between turns only.
 */
export const TURN_BUDGET_TOKENS = 100_000;

/**
 * What a loop's tool results may take inline: the room its context has now, all tools together.
 * A spilled result counts for none. The session reports the context (`createPiSession`); until its
 * first assistant message there is no room, and no result either.
 */
export class TokenBudget {
  private free = 0;
  private reserve = 0;
  private turn = 0;

  /**
   * An assistant message ended, its calls about to run: the window has `freeTokens` left, of which
   * `reserveTokens` are kept for a reply. Below that reserve Pi compacts before the next message.
   */
  startTurn(freeTokens: number, reserveTokens: number): void {
    this.free = freeTokens;
    this.reserve = reserveTokens;
    this.turn = 0;
  }

  /** Tokens the turn's results took inline. */
  turnTokens(): number {
    return this.turn;
  }

  /** Tokens left before the reserve; none is left at zero or below. */
  roomTokens(): number {
    return this.free - this.reserve - this.turn;
  }

  /**
   * Whether `tokens` fit inline; recorded when they do. The result that uses up the room may run
   * into the reserve, never past the window: Pi then compacts before the next message. Refused, it
   * would leave the context just short of compaction, every read of what was kept refused in turn.
   */
  tryReserve(tokens: number): boolean {
    const turn = this.turn + tokens;
    if (tokens > INLINE_CAP_TOKENS || turn > TURN_BUDGET_TOKENS) return false;
    if (this.roomTokens() <= 0 || turn > this.free) return false;
    this.turn = turn;
    return true;
  }

  /** Records tokens delivered without {@link tryReserve}'s consent (a cut text, a tiny one). */
  record(tokens: number): void {
    this.turn += tokens;
  }
}
