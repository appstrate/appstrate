// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { untilAborted } from "../src/until-aborted.ts";

describe("untilAborted", () => {
  it("gives the work's own outcome while the signal is quiet, or without one", async () => {
    const { signal } = new AbortController();
    expect(await untilAborted(Promise.resolve(1), signal)).toBe(1);
    expect(await untilAborted(Promise.resolve(2), undefined)).toBe(2);
    await expect(untilAborted(Promise.reject(new Error("failed")), signal)).rejects.toThrow(
      "failed",
    );
  });

  it("rejects with the signal's own reason, and handles the work's late rejection", async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => void unhandled.push(reason);
    process.on("unhandledRejection", record);
    try {
      const reason = new Error("stopped");
      const before = Promise.withResolvers<void>();
      expect(
        await untilAborted(before.promise, AbortSignal.abort(reason)).catch((e: unknown) => e),
      ).toBe(reason);

      const during = Promise.withResolvers<void>();
      const stop = new AbortController();
      const raced = untilAborted(during.promise, stop.signal);
      stop.abort(reason);
      expect(await raced.catch((e: unknown) => e)).toBe(reason);

      before.reject(new Error("late"));
      during.reject(new Error("late"));
      await Bun.sleep(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", record);
    }
  });
});
