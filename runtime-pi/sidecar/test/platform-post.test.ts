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

const zero = { baseMs: 0, capMs: 0 };
const retry = (count: number) => ({ retry: { count, backoff: zero } });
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

  it("retries 5xx and transport errors, and returns the final answer", async () => {
    const { seen, fetchFn } = scripted([new Error("down"), 500, 503, 204]);
    const res = await postToPlatform({ ...base, fetchFn, ...retry(3) });
    expect(res.status).toBe(204);
    expect(seen).toHaveLength(4);
  });

  it("returns a 429 at once, without retry", async () => {
    const { seen, fetchFn } = scripted([429, 204]);
    const res = await postToPlatform({ ...base, fetchFn, ...retry(3) });
    expect(res.status).toBe(429);
    expect(seen).toHaveLength(1);
  });

  it("does not retry another status", async () => {
    const { seen, fetchFn } = scripted([400, 204]);
    const res = await postToPlatform({ ...base, fetchFn, ...retry(3) });
    expect(res.status).toBe(400);
    expect(seen).toHaveLength(1);
  });

  it("pauses by the configured backoff between retries", async () => {
    const { seen, fetchFn } = scripted([503, 503, 204]);
    const started = Date.now();
    const res = await postToPlatform({
      ...base,
      fetchFn,
      retry: { count: 2, backoff: { baseMs: 40, capMs: 40 } },
    });
    expect(res.status).toBe(204);
    expect(seen).toHaveLength(3);
    expect(Date.now() - started).toBeGreaterThanOrEqual(70);
  });

  it("returns the last retryable answer, or rejects with the last error, once retries are spent", async () => {
    const failing = scripted([503]);
    const res = await postToPlatform({ ...base, fetchFn: failing.fetchFn, ...retry(2) });
    expect(res.status).toBe(503);
    expect(failing.seen).toHaveLength(3);

    const down = scripted([new Error("down")]);
    await expect(postToPlatform({ ...base, fetchFn: down.fetchFn, ...retry(1) })).rejects.toThrow(
      "down",
    );
    expect(down.seen).toHaveLength(2);
  });

  it("stops at the deadline: no pause outlasts it and no attempt follows it", async () => {
    const { seen, fetchFn } = scripted([503]);
    const deadline = AbortSignal.timeout(60);
    const started = Date.now();
    const res = await postToPlatform({
      ...base,
      fetchFn,
      retry: { count: 5, backoff: { baseMs: 30_000, capMs: 30_000 } },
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
        ...retry(5),
        deadline: () => AbortSignal.abort(),
      }),
    ).rejects.toThrow("down");
    expect(seen).toHaveLength(1);
  });

  it("honours the attempt's deadline once its owner has cleared it", async () => {
    const { seen, fetchFn } = scripted([503]);
    const captured = new AbortController();
    let cleared = false;
    const fetchAndAbort = (async (...args: Parameters<typeof fetch>) => {
      const res = await fetchFn(...args);
      captured.abort();
      cleared = true;
      return res;
    }) as typeof fetch;
    const res = await postToPlatform({
      ...base,
      fetchFn: fetchAndAbort,
      ...retry(5),
      deadline: () => (cleared ? undefined : captured.signal),
    });
    expect(res.status).toBe(503);
    expect(seen).toHaveLength(1);
  });

  it("honours a different deadline signal handed out after the attempt started", async () => {
    const { seen, fetchFn } = scripted([503]);
    const later = new AbortController();
    let calls = 0;
    const fetchAndAbort = (async (...args: Parameters<typeof fetch>) => {
      const res = await fetchFn(...args);
      later.abort();
      return res;
    }) as typeof fetch;
    const res = await postToPlatform({
      ...base,
      fetchFn: fetchAndAbort,
      ...retry(5),
      deadline: () => (calls++ === 0 ? new AbortController().signal : later.signal),
    });
    expect(res.status).toBe(503);
    expect(seen).toHaveLength(1);
  });
});
