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
 * What a loop's tool results may take inline: the room its context has now, for all those that go
 * through it (`spillTextIfOverBudget`). A spilled result counts for none; a `read_resource` counts
 * and is never refused. The session reports the room (`createPiSession`); until its first
 * assistant message there is none, and no result either.
 */
export class TokenBudget {
  private room = 0;
  private turn = 0;

  /**
   * An assistant message ended, its calls about to run: `roomTokens` are left before the window's
   * response reserve, where Pi compacts before the next message.
   */
  startTurn(roomTokens: number): void {
    this.room = roomTokens;
    this.turn = 0;
  }

  /** Tokens the turn's results took inline. */
  turnTokens(): number {
    return this.turn;
  }

  /** Tokens left before the reserve; none is left at zero or below. */
  roomTokens(): number {
    return this.room - this.turn;
  }

  /**
   * Whether `tokens` fit inline; recorded when they do. The result that uses up the room is taken
   * whole, whatever the reserve: Pi compacts before the next message. Refused, it would leave the
   * context just short of compaction, every read of what was kept refused in turn. With compaction
   * off (`MODEL_COMPACTION_ENABLED`), that one result may pass the window when the reserve is
   * smaller than it.
   */
  tryReserve(tokens: number): boolean {
    if (tokens > INLINE_CAP_TOKENS || this.turn + tokens > TURN_BUDGET_TOKENS) return false;
    if (this.roomTokens() <= 0) return false;
    this.turn += tokens;
    return true;
  }

  /** Records tokens delivered without {@link tryReserve}'s consent (a cut text, a tiny one, a read). */
  record(tokens: number): void {
    this.turn += tokens;
  }
}
