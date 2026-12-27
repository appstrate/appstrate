// SPDX-License-Identifier: Apache-2.0

/** `src/ui/turn-status.ts` — when a turn started. */

import { describe, expect, it } from "bun:test";
import { turnStartOf } from "../src/ui/turn-status.ts";

describe("turnStartOf", () => {
  const asked = { role: "user", createdAt: new Date("2026-11-26T10:00:00.000Z") };
  const answer = { role: "assistant", createdAt: new Date("2026-11-26T10:00:04.000Z") };

  it("counts from the user message before the assistant one, which a streamed swap keeps", () => {
    expect(turnStartOf([asked, answer], 1)).toBe("2026-11-26T10:00:00.000Z");
    const swapped = { role: "assistant", createdAt: new Date("2026-11-26T10:00:05.000Z") };
    expect(turnStartOf([asked, swapped], 1)).toBe("2026-11-26T10:00:00.000Z");
  });

  it("falls back to the message's own creation without a user message before it", () => {
    expect(turnStartOf([answer], 0)).toBe("2026-11-26T10:00:04.000Z");
    expect(turnStartOf([answer, answer], 1)).toBe("2026-11-26T10:00:04.000Z");
  });
});
