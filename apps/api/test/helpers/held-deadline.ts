// SPDX-License-Identifier: Apache-2.0

import { spyOn } from "bun:test";

/** No deadline of the platform has this duration: only the one under test is held. */
const HELD_MS = 123_457;

/**
 * A deadline that passes when the test says so. Give `ms` to the code under test: its
 * `AbortSignal.timeout(ms)` fires on `pass()`, with a timeout's own reason. What must come before
 * the deadline is then an event the test saw, never a bet on the machine's speed.
 */
export function holdDeadline(): { ms: number; pass: () => void; restore: () => void } {
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const spy = spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
    ms === HELD_MS ? deadline.signal : timeout(ms),
  );
  return {
    ms: HELD_MS,
    pass: () => deadline.abort(new DOMException("The operation timed out.", "TimeoutError")),
    restore: () => spy.mockRestore(),
  };
}
