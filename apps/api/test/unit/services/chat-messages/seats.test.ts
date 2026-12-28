// SPDX-License-Identifier: Apache-2.0

/**
 * Bounded concurrency for the in-process Pi chat engine: the
 * counting gate (cap via CHAT_PI_MAX_CONCURRENCY, default 6) and the 429 capacity
 * error.
 */

import { afterEach, describe, expect, it } from "bun:test";
import {
  acquirePiChatSlot,
  chatCapacityError,
  piChatConcurrencyStats,
  piChatMaxConcurrency,
  warnIfDefaultChatConcurrency,
  resetPiChatConcurrencyStats,
  type PiChatSlot,
} from "../../../../src/services/chat-messages/seats.ts";
import { _resetCacheForTesting } from "@appstrate/env";

const ENV_VAR = "CHAT_PI_MAX_CONCURRENCY";

/** Set (or clear) the cap; the module env is parsed once, so drop its cache. */
function setCap(value: string | undefined): void {
  if (value === undefined) delete process.env[ENV_VAR];
  else process.env[ENV_VAR] = value;
  _resetCacheForTesting();
}

/** Acquire every remaining slot so the gate is saturated; return them for release. */
function drainAllSlots(): PiChatSlot[] {
  const slots: PiChatSlot[] = [];
  for (;;) {
    const slot = acquirePiChatSlot();
    if (!slot) return slots;
    slots.push(slot);
  }
}

describe("piChatMaxConcurrency", () => {
  afterEach(() => {
    setCap(undefined);
  });

  it("defaults to 6 while cloud capacity remains unvalidated", () => {
    setCap(undefined);
    expect(piChatMaxConcurrency()).toBe(6);
  });

  it("reads a positive integer from the env var", () => {
    setCap("2");
    expect(piChatMaxConcurrency()).toBe(2);
  });

  it("treats an empty value as unset", () => {
    setCap("");
    expect(piChatMaxConcurrency()).toBe(6);
  });

  for (const invalid of ["0", "-3", "abc", "2.5"]) {
    it(`fails on invalid input ${JSON.stringify(invalid)} instead of falling back`, () => {
      setCap(invalid);
      expect(() => piChatMaxConcurrency()).toThrow(/CHAT_PI_MAX_CONCURRENCY/);
    });
  }
});

describe("acquirePiChatSlot", () => {
  afterEach(() => {
    setCap(undefined);
  });

  it("returns null once the cap is reached, and frees on release", () => {
    setCap("1");
    const slots = drainAllSlots();
    expect(slots.length).toBeGreaterThanOrEqual(1);
    expect(acquirePiChatSlot()).toBeNull();

    slots[0]!.release();
    const reacquired = acquirePiChatSlot();
    expect(reacquired).not.toBeNull();
    reacquired!.release();
    for (const slot of slots.slice(1)) slot.release();
  });

  it("leaves the last slot to a person's turn, unless it is the only one", () => {
    const woken = () => acquirePiChatSlot({ woken: true });
    setCap("3");
    const held = [woken(), woken()];
    expect(held).not.toContain(null);
    expect(woken()).toBeNull();
    const person = acquirePiChatSlot();
    expect(person).not.toBeNull();
    for (const slot of [...held, person]) slot!.release();

    setCap("1");
    const only = woken();
    expect(only).not.toBeNull();
    expect(woken()).toBeNull();
    only!.release();
  });

  it("release is idempotent — double release never over-frees the gate", () => {
    setCap("1");
    const slots = drainAllSlots();
    const slot = slots[0]!;
    slot.release();
    slot.release();
    // Only ONE slot may be re-acquirable; a second acquire must still hit the cap.
    const a = acquirePiChatSlot();
    expect(a).not.toBeNull();
    expect(acquirePiChatSlot()).toBeNull();
    a!.release();
    for (const s of slots.slice(1)) s.release();
  });
});

describe("chatCapacityError", () => {
  it("is an RFC 9457 429 carrying retry_after", () => {
    const err = chatCapacityError();
    expect(err.status).toBe(429);
    expect(err.code).toBe("chat_capacity");
    expect(err.retryAfter).toBe(5);
    expect(err.toProblemDetail("req_x")).toMatchObject({ retry_after: 5, request_id: "req_x" });
  });
});

describe("capacity signal for sizing the cap", () => {
  afterEach(() => {
    setCap(undefined);
    resetPiChatConcurrencyStats();
  });

  it("records the high-water mark, so a quiet process reads differently from a pinned one", () => {
    setCap("3");
    resetPiChatConcurrencyStats();
    const a = acquirePiChatSlot()!;
    const b = acquirePiChatSlot()!;
    expect(piChatConcurrencyStats()).toMatchObject({ active: 2, highWaterMark: 2, max: 3 });

    // Releasing lowers `active` but must NOT lower the mark — the peak is the
    // whole point: an operator sizing the cap needs what the process ever held,
    // not what it happens to hold when they look.
    a.release();
    b.release();
    expect(piChatConcurrencyStats()).toMatchObject({ active: 0, highWaterMark: 2 });
  });

  it("counts every refusal", () => {
    setCap("1");
    resetPiChatConcurrencyStats();
    const held = acquirePiChatSlot()!;
    expect(acquirePiChatSlot()).toBeNull();
    expect(acquirePiChatSlot()).toBeNull();
    expect(piChatConcurrencyStats()).toMatchObject({ rejected: 2, active: 1, max: 1 });
    held.release();
  });

  it("warns only when the operator set no cap — the default value, chosen, is a decision", () => {
    setCap(undefined);
    expect(warnIfDefaultChatConcurrency()).toBe(true);
    setCap("6");
    expect(warnIfDefaultChatConcurrency()).toBe(false);
    setCap("32");
    expect(piChatMaxConcurrency()).toBe(32);
    expect(warnIfDefaultChatConcurrency()).toBe(false);
  });
});
