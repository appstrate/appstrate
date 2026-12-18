// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { isTransientFailure, readPageWithRetry } from "../src/transcript/use-transcript.ts";

const signal = new AbortController().signal;
const noSleep = async () => {};

describe("isTransientFailure", () => {
  it("retries what carries no answer, a 5xx, 408 and 429; never another refusal", () => {
    expect(isTransientFailure(new TypeError("network"))).toBe(true);
    expect(isTransientFailure({ status: 503 })).toBe(true);
    expect(isTransientFailure({ status: 408 })).toBe(true);
    expect(isTransientFailure({ status: 429 })).toBe(true);
    expect(isTransientFailure({ status: 403 })).toBe(false);
    expect(isTransientFailure({ status: 404 })).toBe(false);
  });
});

describe("readPageWithRetry", () => {
  it("asks again once after a transient failure", async () => {
    let calls = 0;
    const page = await readPageWithRetry(
      async () => {
        calls += 1;
        if (calls === 1) throw { status: 502 };
        return "page";
      },
      signal,
      noSleep,
    );
    expect(page).toBe("page");
    expect(calls).toBe(2);
  });

  it("gives up after the retry, and never retries a refusal", async () => {
    let calls = 0;
    await expect(
      readPageWithRetry(
        async () => {
          calls += 1;
          throw { status: 500 };
        },
        signal,
        noSleep,
      ),
    ).rejects.toEqual({ status: 500 });
    expect(calls).toBe(2);
    calls = 0;
    await expect(
      readPageWithRetry(
        async () => {
          calls += 1;
          throw { status: 403 };
        },
        signal,
        noSleep,
      ),
    ).rejects.toEqual({ status: 403 });
    expect(calls).toBe(1);
  });
});
