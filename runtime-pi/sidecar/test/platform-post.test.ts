// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { platformUrl, postToPlatform } from "../platform-post.ts";

function scripted(answers: Array<number | Error>) {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    const answer = answers[Math.min(seen.length - 1, answers.length - 1)]!;
    if (answer instanceof Error) throw answer;
    return new Response(null, { status: answer });
  }) as unknown as typeof fetch;
  return { seen, fetchFn };
}

const base = { platformApiUrl: "http://api", runToken: "tok", path: "/internal/x" };

describe("platformUrl", () => {
  it("joins with or without a trailing slash", () => {
    expect(platformUrl("http://api", "/internal/x")).toBe("http://api/internal/x");
    expect(platformUrl("http://api/", "/internal/x")).toBe("http://api/internal/x");
    expect(platformUrl("http://api//", "/internal/x?a=1")).toBe("http://api/internal/x?a=1");
  });
});

describe("postToPlatform", () => {
  it("sends the run token, and a JSON content type only with a body", async () => {
    const { seen, fetchFn } = scripted([204]);
    await postToPlatform({ ...base, platformApiUrl: "http://api/", fetchFn, body: "{}" });
    await postToPlatform({ ...base, fetchFn });
    expect(seen[0]!.url).toBe("http://api/internal/x");
    expect(seen[0]!.init.headers).toEqual({
      Authorization: "Bearer tok",
      "Content-Type": "application/json",
    });
    expect(seen[0]!.init.body).toBe("{}");
    expect(seen[1]!.init.headers).toEqual({ Authorization: "Bearer tok" });
    expect(seen[1]!.init.body).toBeUndefined();
  });

  it("makes one attempt by default, even on a 5xx", async () => {
    const { seen, fetchFn } = scripted([503]);
    const res = await postToPlatform({ ...base, fetchFn });
    expect(res.status).toBe(503);
    expect(seen).toHaveLength(1);
  });

  it("retries 5xx, 429 and transport errors, and returns the final answer", async () => {
    const { seen, fetchFn } = scripted([new Error("down"), 429, 503, 204]);
    const res = await postToPlatform({ ...base, fetchFn, retries: 3, retryDelayMs: () => 0 });
    expect(res.status).toBe(204);
    expect(seen).toHaveLength(4);
  });

  it("does not retry another status", async () => {
    const { seen, fetchFn } = scripted([400, 204]);
    const res = await postToPlatform({ ...base, fetchFn, retries: 3, retryDelayMs: () => 0 });
    expect(res.status).toBe(400);
    expect(seen).toHaveLength(1);
  });

  it("returns the last retryable answer, or rejects with the last error, once retries are spent", async () => {
    const throttled = scripted([429]);
    const res = await postToPlatform({
      ...base,
      fetchFn: throttled.fetchFn,
      retries: 2,
      retryDelayMs: () => 0,
    });
    expect(res.status).toBe(429);
    expect(throttled.seen).toHaveLength(3);

    const down = scripted([new Error("down")]);
    await expect(
      postToPlatform({ ...base, fetchFn: down.fetchFn, retries: 1, retryDelayMs: () => 0 }),
    ).rejects.toThrow("down");
    expect(down.seen).toHaveLength(2);
  });

  it("stops at the deadline: no pause outlasts it and no attempt follows it", async () => {
    const { seen, fetchFn } = scripted([503]);
    const deadline = AbortSignal.timeout(60);
    const started = Date.now();
    const res = await postToPlatform({
      ...base,
      fetchFn,
      retries: 5,
      retryDelayMs: () => 30_000,
      deadline: () => deadline,
    });
    expect(res.status).toBe(503);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(seen).toHaveLength(1);
  });

  it("makes no retry once the deadline has already passed", async () => {
    const { seen, fetchFn } = scripted([new Error("down")]);
    await expect(
      postToPlatform({
        ...base,
        fetchFn,
        retries: 5,
        retryDelayMs: () => 0,
        deadline: () => AbortSignal.abort(),
      }),
    ).rejects.toThrow("down");
    expect(seen).toHaveLength(1);
  });
});
