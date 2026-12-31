// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for `runRemote` — the polling-based remote execution path.
 *
 * The runner is exercised end-to-end with an injected `fetch` so each
 * test can script the platform's responses (trigger → run-record
 * polls → terminal). Polling cadence is set to 1ms so the
 * iteration count drives the timing rather than wall-clock waits.
 */

import { describe, it, expect, afterEach, beforeEach } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAttachments } from "../src/commands/run/attachments.ts";
import {
  EXIT_INPUT_REQUIRED,
  runRemote,
  RemoteRunError,
  type RunRemoteOptions,
  type RemoteRunOutcome,
  type RemoteRunRecord,
} from "../src/commands/run/remote-runner.ts";
import { runIsolated } from "./helpers/isolated-process.ts";

// ---------------------------------------------------------------------------
// Test harness — scripted fetch
// ---------------------------------------------------------------------------

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string | undefined;
}

interface FetchResponseSpec {
  status?: number;
  headers?: Record<string, string>;
  contentType?: string;
  body: unknown;
}

/**
 * Build a fetch impl that dispatches by URL pattern + method, optionally
 * advancing through a queue of responses for the same key. Each invocation
 * appends to `calls` so tests can assert on the exact request sequence.
 */
function makeFetchImpl(
  routes: Record<string, FetchResponseSpec | FetchResponseSpec[]>,
  calls: FetchCall[],
): typeof fetch {
  // Snapshot of remaining responses per key — mutates as the script runs.
  const queues = new Map<string, FetchResponseSpec[]>();
  for (const [key, spec] of Object.entries(routes)) {
    queues.set(key, Array.isArray(spec) ? [...spec] : [spec]);
  }

  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const urlStr =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headersObj: Record<string, string> = {};
    const initHeaders = init?.headers;
    if (initHeaders) {
      const h = new Headers(initHeaders);
      h.forEach((v, k) => {
        headersObj[k] = v;
      });
    }
    const sent = init?.body;
    const body =
      sent instanceof Blob ? await sent.text() : typeof sent === "string" ? sent : undefined;
    calls.push({ url: urlStr, method, headers: headersObj, body });

    // Match by `<METHOD> <pathPattern>` keys. The patterns are URL-suffix
    // checks so query strings and origins can vary without breaking matches.
    const key = matchRoute(method, urlStr, queues);
    if (!key && isTranscriptUrl(urlStr)) {
      // A run whose script names no transcript has stored none.
      return Response.json({ object: "list", data: [], hasMore: false });
    }
    if (!key) {
      throw new Error(`unrouted fetch: ${method} ${urlStr}`);
    }
    const queue = queues.get(key)!;
    const spec = queue.length > 1 ? queue.shift()! : queue[0]!;

    const responseBody =
      spec.contentType === "text/plain" || typeof spec.body === "string"
        ? String(spec.body)
        : JSON.stringify(spec.body);

    return new Response(responseBody, {
      status: spec.status ?? 200,
      headers: { "Content-Type": spec.contentType ?? "application/json", ...spec.headers },
    });
  };
  // Bun's `typeof fetch` carries a `preconnect` static method we don't
  // need to model in tests — the cast is safe because the runner only
  // ever calls the function form.
  return impl as unknown as typeof fetch;
}

function matchRoute(
  method: string,
  url: string,
  queues: Map<string, FetchResponseSpec[]>,
): string | null {
  for (const key of queues.keys()) {
    const [m, ...rest] = key.split(" ");
    const pattern = rest.join(" ");
    if (m !== method) continue;
    // The run record's key is a prefix of its transcript's: each matches its own.
    if (isTranscriptUrl(url) !== isTranscriptUrl(pattern)) continue;
    if (url.includes(pattern)) return key;
  }
  return null;
}

function isTranscriptUrl(url: string): boolean {
  return new URL(url, "https://app.example.com").pathname.endsWith("/transcript");
}

interface CapturedWriters {
  stdout: string[];
  stderr: string[];
  files: Record<string, string>;
}

function makeWriters(): CapturedWriters {
  return { stdout: [], stderr: [], files: {} };
}

function buildBaseOpts(over: Partial<RunRemoteOptions> = {}): RunRemoteOptions {
  return {
    instance: "https://app.example.com",
    bearerToken: "ask_test_key",
    spaceId: "spc_1",
    orgId: "org_1",
    scope: "@system",
    name: "hello-world",
    input: { greeting: "hi" },
    json: false,
    bundleLabel: "@system/hello-world",
    pollIntervalMs: 1,
    transcriptIntervalMs: 0,
    // Keep the production schedule's LENGTH (2 retries) so the retry-budget
    // assertions stay meaningful, but drop the real 500/1500 ms backoffs.
    transientRetryDelaysMs: [1, 1],
    ...over,
  };
}

function recordSummary(over: Partial<RemoteRunRecord> = {}): RemoteRunRecord {
  return {
    id: "run_test_1",
    status: "success",
    packageId: "@system/hello-world",
    spaceId: "spc_1",
    orgId: "org_1",
    input: null,
    result: { output: { ok: true } },
    error: null,
    checkpoint: null,
    cost: 0.0123,
    token_usage: null,
    started_at: "2026-04-29T10:00:00Z",
    completed_at: "2026-04-29T10:00:42Z",
    duration: 42_000,
    version_label: null,
    model_label: null,
    model_source: null,
    ...over,
  };
}

let writers: CapturedWriters;
beforeEach(() => {
  writers = makeWriters();
});

function withCapturedWriters(opts: RunRemoteOptions): RunRemoteOptions {
  return {
    ...opts,
    writeStdout: (chunk) => writers.stdout.push(chunk),
    writeStderr: (chunk) => writers.stderr.push(chunk),
    writeFile: async (p, contents) => {
      writers.files[p] = contents;
    },
  };
}

/**
 * Most tests drive the runner all the way to a terminal status.
 * `runRemote` returns a discriminated union (terminal | detached), so
 * narrow once here instead of repeating the `kind` check in every
 * assertion block. Fails loudly if the runner detached unexpectedly.
 */
async function runToTerminal(
  opts: RunRemoteOptions,
  signal: AbortSignal,
): Promise<Extract<RemoteRunOutcome, { kind: "terminal" }>> {
  const outcome = await runRemote(opts, signal);
  if (outcome.kind !== "terminal") {
    throw new Error(`expected a terminal outcome, got kind="${outcome.kind}"`);
  }
  return outcome;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("runRemote — URL encoding (regression #355)", () => {
  it("trigger URL contains a literal '@', never percent-encoded", async () => {
    // Hono's RegExpRouter route `/agents/:scope{@[^/]+}/:name/run` matches
    // against the raw (encoded) request path. `encodeURIComponent("@x")`
    // produces `%40x`, which fails the `@[^/]+` constraint and 404s. Same
    // gotcha as `bundle-fetch.ts:buildBundleUrl` — kept as a regression
    // test so a future "let's encode for safety" refactor doesn't silently
    // break every published-agent run.
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@pierre-cabriere/hello-world/run": {
          status: 201,
          body: { id: "run_url" },
        },
        "GET /api/runs/run_url": {
          status: 200,
          body: recordSummary({ id: "run_url", status: "success" }),
        },
      },
      calls,
    );

    await runRemote(
      withCapturedWriters(
        buildBaseOpts({
          fetchImpl,
          scope: "@pierre-cabriere",
          name: "hello-world",
        }),
      ),
      new AbortController().signal,
    );

    const trigger = calls.find((c) => c.method === "POST" && c.url.includes("/run"))!;
    expect(trigger.url).toContain("/api/agents/@pierre-cabriere/hello-world/run");
    expect(trigger.url).not.toContain("%40");
  });
});

describe("runRemote — transcript tail", () => {
  const prompt = {
    id: "1",
    turn_id: "run_test_1",
    kind: "message",
    role: "user",
    parts: [{ type: "text", content: "go" }],
  };
  const answer = {
    id: "2",
    turn_id: "run_test_1",
    kind: "message",
    role: "assistant",
    parts: [
      { type: "reasoning", content: "thinking it over" },
      { type: "text", content: "Working on it." },
    ],
    message: "msg_streamed",
  };
  const output = {
    id: "5",
    turn_id: "run_test_1",
    kind: "step",
    type: "output",
    level: "info",
    data: { output: { n: 1 } },
  };

  function tailScript(calls: FetchCall[]) {
    return makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": { status: 201, body: { id: "run_test_1" } },
        "GET /api/runs/run_test_1/transcript": [
          // Tick 1: a full page, followed at once by the rest.
          { body: { object: "list", data: [prompt], hasMore: true } },
          { body: { object: "list", data: [answer], hasMore: false } },
          // Tick 2: nothing new while the run is still running.
          { body: { object: "list", data: [], hasMore: false } },
          // The drain after the terminal status: the run's last entry.
          { body: { object: "list", data: [output], hasMore: false } },
        ],
        "GET /api/runs/run_test_1": [
          { status: 200, body: recordSummary({ status: "running" }) },
          { status: 200, body: recordSummary({ status: "success" }) },
        ],
      },
      calls,
    );
  }

  it("renders each entry through the local sink, the output line before the finalize", async () => {
    const calls: FetchCall[] = [];
    const opts = withCapturedWriters(buildBaseOpts({ fetchImpl: tailScript(calls) }));
    await runToTerminal(opts, new AbortController().signal);

    const stdout = writers.stdout.join("");
    expect(stdout).toContain("Working on it.");
    // Collapsed at the default verbosity, as a local run renders it.
    expect(stdout).not.toContain("thinking it over");
    expect(stdout).not.toContain("go\n");
    const outputAt = stdout.indexOf('✓ output: {"n":1}');
    expect(outputAt).toBeGreaterThan(stdout.indexOf("Working on it."));
    expect(stdout.indexOf("[run complete]")).toBeGreaterThan(outputAt);

    // Each page starts after the last entry rendered.
    const pages = calls.filter((c) => c.url.includes("/transcript")).map((c) => new URL(c.url));
    expect(pages.map((url) => url.searchParams.get("after"))).toEqual([null, "1", "2", "2"]);
    expect(pages.every((url) => url.searchParams.get("limit") === "200")).toBe(true);
  });

  it("writes each entry as the same JSONL event a local run writes, without its id, its turn or its message key", async () => {
    const calls: FetchCall[] = [];
    const opts = withCapturedWriters(buildBaseOpts({ fetchImpl: tailScript(calls), json: true }));
    await runToTerminal(opts, new AbortController().signal);

    const events = writers.stdout
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; entry?: unknown });
    const entries = events.filter((e) => e.type === "appstrate.transcript.entry");
    expect(entries.map((e) => e.entry)).toEqual(
      [prompt, answer, output].map(
        ({ id: _id, turn_id: _turn, message: _key, ...entry }: Record<string, unknown>) => entry,
      ),
    );
    expect(events.at(-1)!.type).toBe("appstrate.finalize");
  });

  it("retries a failed page on the next tick, rendering every entry once", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": { status: 201, body: { id: "run_test_1" } },
        "GET /api/runs/run_test_1/transcript": [
          { status: 503, body: { detail: "unavailable" } },
          { body: { object: "list", data: [answer], hasMore: false } },
          { body: { object: "list", data: [], hasMore: false } },
        ],
        "GET /api/runs/run_test_1": [
          { status: 200, body: recordSummary({ status: "running" }) },
          { status: 200, body: recordSummary({ status: "success" }) },
        ],
      },
      calls,
    );
    const opts = withCapturedWriters(buildBaseOpts({ fetchImpl }));
    await runToTerminal(opts, new AbortController().signal);

    expect(writers.stderr.join("")).toContain("warn: transcript refresh failed (will retry)");
    expect(writers.stdout.join("").split("Working on it.")).toHaveLength(2);
  });
});

describe("runRemote — transcript tail resilience", () => {
  const answer = {
    id: "2",
    turn_id: "run_test_1",
    kind: "message",
    role: "assistant",
    parts: [{ type: "text", content: "Working on it." }],
  };
  const running = { status: 200, body: recordSummary({ status: "running" }) };
  const done = { status: 200, body: recordSummary({ status: "success" }) };
  const trigger = {
    "POST /api/agents/@system/hello-world/run": { status: 201, body: { id: "run_test_1" } },
  };

  it("waits out a 429's Retry-After before reading the transcript again", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        ...trigger,
        "GET /api/runs/run_test_1/transcript": [
          { status: 429, headers: { "Retry-After": "0.2" }, body: { detail: "slow down" } },
          { body: { object: "list", data: [answer], hasMore: false } },
        ],
        "GET /api/runs/run_test_1": done,
      },
      calls,
    );
    const startedAt = Date.now();
    const outcome = await runToTerminal(
      withCapturedWriters(buildBaseOpts({ fetchImpl })),
      new AbortController().signal,
    );
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(190);
    expect(outcome.exitCode).toBe(0);
    expect(writers.stdout.join("")).toContain("Working on it.");
  });

  it("does not read the transcript on every tick", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        ...trigger,
        "GET /api/runs/run_test_1": [running, running, running, running, running, done],
      },
      calls,
    );
    await runToTerminal(
      withCapturedWriters(
        buildBaseOpts({ fetchImpl, pollIntervalMs: 20, transcriptIntervalMs: 1_000 }),
      ),
      new AbortController().signal,
    );
    // One read on the first tick, one for the final drain.
    expect(calls.filter((c) => c.url.includes("/transcript"))).toHaveLength(2);
  });

  it("retries the final drain, and exits non-zero when the transcript stays unreadable", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        ...trigger,
        "GET /api/runs/run_test_1/transcript": { status: 503, body: { detail: "down" } },
        "GET /api/runs/run_test_1": done,
      },
      calls,
    );
    const outcome = await runToTerminal(
      withCapturedWriters(buildBaseOpts({ fetchImpl })),
      new AbortController().signal,
    );
    expect(outcome.status).toBe("success");
    expect(outcome.exitCode).toBe(1);
    expect(writers.stderr.join("")).toContain("transcript is incomplete");
    // The tick's attempt, then every attempt of the drain.
    expect(calls.filter((c) => c.url.includes("/transcript")).length).toBeGreaterThan(2);
  });

  for (const status of [404, 405]) {
    it(`stops tailing on an instance whose transcript route answers ${status}, exiting on the run's status`, async () => {
      const calls: FetchCall[] = [];
      const fetchImpl = makeFetchImpl(
        {
          ...trigger,
          "GET /api/runs/run_test_1/transcript": { status, body: { detail: "Not Found" } },
          "GET /api/runs/run_test_1": [running, running, running, done],
        },
        calls,
      );
      const outcome = await runToTerminal(
        withCapturedWriters(buildBaseOpts({ fetchImpl })),
        new AbortController().signal,
      );
      expect(outcome.exitCode).toBe(0);
      expect(writers.stderr.join("").split("serves no run transcript")).toHaveLength(2);
      expect(writers.stderr.join("")).not.toContain("transcript is incomplete");
      expect(calls.filter((c) => c.url.includes("/transcript"))).toHaveLength(1);
    });
  }

  it("fails on a 404 once the transcript route has served a page", async () => {
    const fetchImpl = makeFetchImpl(
      {
        ...trigger,
        "GET /api/runs/run_test_1/transcript": [
          { body: { object: "list", data: [answer], hasMore: false } },
          { status: 404, body: { detail: "Not Found" } },
        ],
        "GET /api/runs/run_test_1": [running, done],
      },
      [],
    );
    const outcome = await runToTerminal(
      withCapturedWriters(buildBaseOpts({ fetchImpl })),
      new AbortController().signal,
    );
    expect(outcome.exitCode).toBe(1);
    expect(writers.stderr.join("")).toContain("transcript is incomplete");
    expect(writers.stderr.join("")).not.toContain("serves no run transcript");
  });

  it("caps the final drain's wait, whatever Retry-After names", async () => {
    const fetchImpl = makeFetchImpl(
      {
        ...trigger,
        "GET /api/runs/run_test_1/transcript": [
          { status: 429, headers: { "Retry-After": "3600" }, body: { detail: "slow down" } },
          { body: { object: "list", data: [answer], hasMore: false } },
        ],
        "GET /api/runs/run_test_1": done,
      },
      [],
    );
    const startedAt = Date.now();
    const outcome = await runToTerminal(
      withCapturedWriters(buildBaseOpts({ fetchImpl, maxDrainWaitMs: 50 })),
      new AbortController().signal,
    );
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(outcome.exitCode).toBe(0);
    expect(writers.stdout.join("")).toContain("Working on it.");
  });

  it("ends the final drain's wait on the run's signal, the transcript incomplete", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        ...trigger,
        "GET /api/runs/run_test_1/transcript": {
          status: 429,
          headers: { "Retry-After": "3600" },
          body: { detail: "slow down" },
        },
        "GET /api/runs/run_test_1": done,
        "POST /api/runs/run_test_1/cancel": { status: 200, body: {} },
      },
      calls,
    );
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const startedAt = Date.now();
    const outcome = await runToTerminal(
      withCapturedWriters(buildBaseOpts({ fetchImpl })),
      controller.signal,
    );
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(outcome.exitCode).toBe(1);
    expect(writers.stderr.join("")).toContain("transcript is incomplete");
    // The tick's read, then one drain attempt: none is retried once the signal has fired.
    expect(calls.filter((c) => c.url.includes("/transcript"))).toHaveLength(2);
  });

  it("skips an entry it cannot read with one warning, and goes on after it", async () => {
    const calls: FetchCall[] = [];
    const future = {
      id: "3",
      turn_id: "run_test_1",
      kind: "step",
      type: "from_the_future",
      level: "info",
      data: {},
    };
    const later = { ...answer, id: "4" };
    const fetchImpl = makeFetchImpl(
      {
        ...trigger,
        "GET /api/runs/run_test_1/transcript": [
          { body: { object: "list", data: [answer, future], hasMore: true } },
          { body: { object: "list", data: [future, later], hasMore: false } },
          { body: { object: "list", data: [], hasMore: false } },
        ],
        "GET /api/runs/run_test_1": [running, done],
      },
      calls,
    );
    const outcome = await runToTerminal(
      withCapturedWriters(buildBaseOpts({ fetchImpl })),
      new AbortController().signal,
    );
    expect(outcome.exitCode).toBe(0);
    expect(writers.stdout.join("").split("Working on it.")).toHaveLength(3);
    expect(writers.stderr.join("").split("cannot read")).toHaveLength(2);
    const afters = calls
      .filter((c) => c.url.includes("/transcript"))
      .map((c) => new URL(c.url).searchParams.get("after"));
    expect(afters[1]).toBe("3");
  });
});

describe("runRemote — record-poll failure budget", () => {
  it("gives up once the record poll has failed for the whole budget, not before", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": { status: 201, body: { id: "run_test_1" } },
        "GET /api/runs/run_test_1": { status: 503, body: { detail: "down" } },
      },
      calls,
    );
    const startedAt = Date.now();
    await expect(
      runRemote(
        withCapturedWriters(
          buildBaseOpts({ fetchImpl, pollIntervalMs: 5, recordFailureBudgetMs: 150 }),
        ),
        new AbortController().signal,
      ),
    ).rejects.toThrow(/Gave up tailing run/);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(140);
    // Far more than the 20 attempts the old count allowed in the same time at this cadence.
    expect(calls.filter((c) => c.url.endsWith("/api/runs/run_test_1")).length).toBeGreaterThan(5);
  });
});

describe("runRemote — happy path", () => {
  it("triggers, polls to terminal success, returns exit code 0", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": {
          status: 201,
          body: { id: "run_test_1" },
        },
        "GET /api/runs/run_test_1": [
          { status: 200, body: recordSummary({ status: "running" }) },
          {
            status: 200,
            body: recordSummary({
              status: "success",
              token_usage: { input_tokens: 100, output_tokens: 200 },
            }),
          },
        ],
      },
      calls,
    );

    const opts = withCapturedWriters(buildBaseOpts({ fetchImpl }));
    const outcome = await runToTerminal(opts, new AbortController().signal);

    expect(outcome.runId).toBe("run_test_1");
    expect(outcome.status).toBe("success");
    expect(outcome.exitCode).toBe(0);
    expect(outcome.record.cost).toBe(0.0123);

    // Trigger headers carry the bearer + X-Space-Id + X-Org-Id
    const trigger = calls.find((c) => c.method === "POST" && c.url.includes("/run"))!;
    expect(trigger.headers["authorization"]).toBe("Bearer ask_test_key");
    expect(trigger.headers["x-space-id"]).toBe("spc_1");
    expect(trigger.headers["x-org-id"]).toBe("org_1");
    expect(JSON.parse(trigger.body!)).toEqual({ input: { greeting: "hi" } });

    // Stderr carries the "→ running" preamble (parity with local mode).
    expect(writers.stderr.join("")).toContain("→ running @system/hello-world (reporting to");

    // Stdout carries the metric line and the `[run complete]` finalize
    // line — same surface the local human sink emits.
    const stdout = writers.stdout.join("");
    expect(stdout).toContain("[run complete]");
    expect(stdout).toMatch(/∑ tokens in=100 out=200 +\$0\.0123/);
  });

  it("forwards modelId and version override to the trigger", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@scope/agent/run": { status: 201, body: { id: "run_2" } },
        "GET /api/runs/run_2": {
          status: 200,
          body: recordSummary({ id: "run_2", status: "success" }),
        },
      },
      calls,
    );

    const opts = withCapturedWriters(
      buildBaseOpts({
        fetchImpl,
        scope: "@scope",
        name: "agent",
        spec: "1.2.3",
        modelId: "claude-opus-4-7",
      }),
    );

    await runRemote(opts, new AbortController().signal);

    const trigger = calls.find((c) => c.method === "POST" && c.url.includes("/run"))!;
    expect(trigger.url).toContain("version=1.2.3");
    const body = JSON.parse(trigger.body!);
    expect(body.modelId).toBe("claude-opus-4-7");
    expect("connection_overrides" in body).toBe(false);
  });

  it("forwards --connection picks to the trigger as connection_overrides", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@scope/agent/run": { status: 201, body: { id: "run_co" } },
        "GET /api/runs/run_co": {
          status: 200,
          body: recordSummary({ id: "run_co", status: "success" }),
        },
      },
      calls,
    );
    const connectionOverrides = { "@appstrate/clickup": ["11111111-1111-4111-8111-111111111111"] };

    await runRemote(
      withCapturedWriters(
        buildBaseOpts({ fetchImpl, scope: "@scope", name: "agent", connectionOverrides }),
      ),
      new AbortController().signal,
    );

    const trigger = calls.find((c) => c.method === "POST" && c.url.includes("/run"))!;
    expect(JSON.parse(trigger.body!).connection_overrides).toEqual(connectionOverrides);
  });

  it("sends the message beside the input, its text as it was written", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": { status: 201, body: { id: "run_m" } },
        "GET /api/runs/run_m": {
          status: 200,
          body: recordSummary({ id: "run_m", status: "success" }),
        },
      },
      calls,
    );
    const message = "  Sort my inbox.\n\n";

    await runRemote(
      withCapturedWriters(buildBaseOpts({ fetchImpl, message })),
      new AbortController().signal,
    );

    const trigger = calls.find((c) => c.method === "POST" && c.url.includes("/run"))!;
    expect(JSON.parse(trigger.body!)).toEqual({
      input: { greeting: "hi" },
      message: { text: message },
    });
  });

  it("forwards Idempotency-Key when provided", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": { status: 201, body: { id: "run_3" } },
        "GET /api/runs/run_3": {
          status: 200,
          body: recordSummary({ id: "run_3", status: "success" }),
        },
      },
      calls,
    );

    const opts = withCapturedWriters(buildBaseOpts({ fetchImpl, idempotencyKey: "k_abc123" }));
    await runRemote(opts, new AbortController().signal);

    const trigger = calls.find((c) => c.method === "POST" && c.url.includes("/run"))!;
    expect(trigger.headers["idempotency-key"]).toBe("k_abc123");
  });

  it("writes the final RunResult JSON to --output path when set", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": { status: 201, body: { id: "run_4" } },
        "GET /api/runs/run_4": {
          status: 200,
          body: recordSummary({
            id: "run_4",
            status: "success",
            result: { output: { final: 42 } },
          }),
        },
      },
      calls,
    );

    const opts = withCapturedWriters(buildBaseOpts({ fetchImpl, outputPath: "/tmp/out.json" }));
    await runRemote(opts, new AbortController().signal);

    expect(writers.files["/tmp/out.json"]).toBeDefined();
    const parsed = JSON.parse(writers.files["/tmp/out.json"]!);
    // Shape parity with the local `--output` (canonical AFPS RunResult).
    // No `runId`/`instance` on the wire payload — those are the runner's
    // private debugging extras carried only on stderr/JSONL envelopes.
    // The local `RunResult` has no such fields and we want byte-for-byte
    // parity here.
    expect(parsed).toEqual({
      status: "success",
      output: { final: 42 },
      durationMs: 42_000,
      cost: 0.0123,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
  });

  it("--output payload carries error envelope on non-success", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": { status: 201, body: { id: "run_4e" } },
        "GET /api/runs/run_4e": {
          status: 200,
          body: recordSummary({
            id: "run_4e",
            status: "failed",
            error: "Provider rejected request",
            result: null,
          }),
        },
      },
      calls,
    );

    const opts = withCapturedWriters(buildBaseOpts({ fetchImpl, outputPath: "/tmp/out.err.json" }));
    await runRemote(opts, new AbortController().signal);

    const parsed = JSON.parse(writers.files["/tmp/out.err.json"]!);
    expect(parsed.status).toBe("failed");
    // `RunError` shape — local writes `{ code, message }`. We supply a
    // canonical `code` so consumers downstream can branch on it instead
    // of having to parse the human message.
    expect(parsed.error).toEqual({
      code: "remote_run_error",
      message: "Provider rejected request",
    });
    expect(parsed.output).toBeNull();
  });

  it("emits the metric and finalize envelopes on stdout in --json mode (parity with local)", async () => {
    const USAGE = {
      input_tokens: 150_000,
      output_tokens: 20,
      tiers: [{ input_tokens_above: 100_000, input_tokens: 140_000, output_tokens: 10 }],
    };
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": { status: 201, body: { id: "run_5" } },
        "GET /api/runs/run_5": {
          status: 200,
          body: recordSummary({
            id: "run_5",
            status: "success",
            token_usage: USAGE,
            result: { output: { greeting: "hi" } },
          }),
        },
      },
      calls,
    );

    const opts = withCapturedWriters(buildBaseOpts({ fetchImpl, json: true }));
    await runRemote(opts, new AbortController().signal);

    const lines = writers.stdout.join("").split("\n").filter(Boolean);
    const types = lines.map((l) => JSON.parse(l).type);

    // Its own `appstrate.remote.triggered` envelope first, so jq pipelines
    // can pick the run id, then the metric and finalize envelopes the local
    // path ends with. No transcript entry: the run's transcript is not tailed.
    expect(types).toEqual(["appstrate.remote.triggered", "appstrate.metric", "appstrate.finalize"]);

    // Sanity-check the metric shape — usage + cost flow through.
    const metric = lines.map((l) => JSON.parse(l)).find((e) => e.type === "appstrate.metric");
    expect(metric.usage).toEqual(USAGE);
    expect(metric.cost).toBe(0.0123);
    // Stamped with the run's own `completed_at`, not the CLI's clock.
    expect(metric.timestamp).toBe(Date.parse("2026-04-29T10:00:42Z"));
    const finalized = lines.map((l) => JSON.parse(l)).find((e) => e.type === "appstrate.finalize");
    expect(finalized.result.output).toEqual({ greeting: "hi" });
    // The tier bands survive, so the result prices as the platform did.
    expect(finalized.result.usage).toEqual(USAGE);
  });
});

describe("runRemote — attached files", () => {
  const LAUNCH = "POST /api/agents/@system/hello-world/run";
  const STORAGE = "https://storage.example.net";

  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "appstrate-run-attach-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  /** `files` written to disk, then read as `--attach` reads them. */
  async function attach(files: Record<string, string>) {
    const paths = Object.keys(files).map((name) => join(dir, name));
    await Promise.all(Object.values(files).map((text, at) => writeFile(paths[at]!, text)));
    return readAttachments(paths);
  }

  /** What `POST /api/uploads` answers for a file it takes. */
  const taken = (id: string, mime: string): FetchResponseSpec => ({
    status: 201,
    body: {
      object: "upload",
      id: `upl_${id}`,
      uri: `upload://upl_${id}`,
      url: `${STORAGE}/${id}?signature=s`,
      method: "PUT",
      headers: { "Content-Type": mime, "If-None-Match": "*" },
      expiresAt: "2026-04-29T10:15:00Z",
    },
  });

  /** What it answers to one request too many; `retryAfter`, in seconds: it is only delayed. */
  const tooMany = (retryAfter?: string): FetchResponseSpec => ({
    status: 429,
    ...(retryAfter ? { headers: { "Retry-After": retryAfter } } : {}),
    contentType: "application/problem+json",
    body: { detail: "Too many requests. Please try again shortly." },
  });

  /** A platform that takes two files; `onBytes` runs before the bytes of one are recorded. */
  function platform(
    calls: FetchCall[],
    over: Record<string, FetchResponseSpec | FetchResponseSpec[]> = {},
    onBytes: (init: RequestInit) => void = () => {},
  ): typeof fetch {
    const scripted = makeFetchImpl(
      {
        "POST /api/uploads": [taken("a", "application/pdf"), taken("b", "text/plain")],
        [`PUT ${STORAGE}`]: { body: "" },
        [LAUNCH]: { status: 201, body: { id: "run_f" } },
        "GET /api/runs/run_f": { body: recordSummary({ id: "run_f" }) },
        ...over,
      },
      calls,
    );
    return (async (input, init) => {
      if (init?.method === "PUT") onBytes(init);
      return scripted(input, init);
    }) as typeof fetch;
  }

  const run = (over: Partial<RunRemoteOptions>, signal = new AbortController().signal) =>
    runRemote(withCapturedWriters(buildBaseOpts(over)), signal);

  const sent = (calls: FetchCall[]) => calls.map(({ method, url }) => `${method} ${url}`);
  const launches = (calls: FetchCall[]) => calls.filter(({ url }) => url.endsWith("/run"));
  const reservations = (calls: FetchCall[]) =>
    calls.filter(({ url }) => url.endsWith("/api/uploads"));

  it("uploads each file, then launches with their addresses in the order given", async () => {
    const calls: FetchCall[] = [];
    const attachments = await attach({ "report.pdf": "%PDF-1.7", "notes.txt": "hello" });

    await run({ fetchImpl: platform(calls), message: "Compare them.", attachments });

    expect(sent(calls).slice(0, 5)).toEqual([
      "POST https://app.example.com/api/uploads",
      `PUT ${STORAGE}/a?signature=s`,
      "POST https://app.example.com/api/uploads",
      `PUT ${STORAGE}/b?signature=s`,
      "POST https://app.example.com/api/agents/@system/hello-world/run",
    ]);
    const [asked, put, askedNext, putNext, launch] = calls;
    expect(asked!.headers).toMatchObject({
      authorization: "Bearer ask_test_key",
      "x-space-id": "spc_1",
      "x-org-id": "org_1",
    });
    expect([asked, askedNext].map((call) => JSON.parse(call!.body!))).toEqual([
      { name: "report.pdf", size: 8, mime: "application/pdf" },
      { name: "notes.txt", size: 5, mime: "text/plain" },
    ]);
    expect([put!.body, putNext!.body]).toEqual(["%PDF-1.7", "hello"]);
    // The storage may be another host: it gets the headers signed for it, and no credential.
    expect(put!.headers).toEqual({ "content-type": "application/pdf", "if-none-match": "*" });
    expect(JSON.parse(launch!.body!).message).toEqual({
      text: "Compare them.",
      files: ["upload://upl_a", "upload://upl_b"],
    });
  });

  it("launches on files alone, without a text", async () => {
    const calls: FetchCall[] = [];
    const attachments = await attach({ "report.pdf": "%PDF-1.7" });
    await run({ fetchImpl: platform(calls), attachments });

    expect(JSON.parse(launches(calls)[0]!.body!)).toEqual({
      input: { greeting: "hi" },
      message: { files: ["upload://upl_a"] },
    });
  });

  it("uploads nothing again when the launch is retried", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = platform(calls, {
      [LAUNCH]: [
        { status: 503, body: { error: "service unavailable" } },
        { status: 201, body: { id: "run_f" } },
      ],
    });
    await run({ fetchImpl, attachments: await attach({ "report.pdf": "%PDF-1.7" }) });

    const [first, second] = launches(calls);
    expect(second!.body).toBe(first!.body);
    expect(reservations(calls)).toHaveLength(1);
  });

  it("waits for as long as the platform asks, says so, then asks for the same file again", async () => {
    const calls: FetchCall[] = [];
    const [first, last] = [taken("a", "application/pdf"), taken("b", "text/plain")];
    const fetchImpl = platform(calls, {
      "POST /api/uploads": [first, tooMany("0.1"), tooMany("0.1"), last],
    });
    const attachments = await attach({ "report.pdf": "%PDF-1.7", "notes.txt": "hello" });
    const startedAt = Date.now();

    await run({ fetchImpl, attachments });

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(190);
    expect(reservations(calls).map(({ body }) => JSON.parse(body!).name)).toEqual([
      "report.pdf",
      ...Array(3).fill("notes.txt"),
    ]);
    expect(calls.filter(({ method }) => method === "PUT").map(({ body }) => body)).toEqual([
      "%PDF-1.7",
      "hello",
    ]);
    expect(launches(calls).map(({ body }) => JSON.parse(body!).message.files)).toEqual([
      ["upload://upl_a", "upload://upl_b"],
    ]);
    const told = `warn: upload of ${join(dir, "notes.txt")} delayed by the platform (will retry in 1s)\n`;
    expect(writers.stderr.filter((line) => line.startsWith("warn:"))).toEqual([told, told]);
  });

  it("sends the bytes of a delayed file again, whole, on the same reservation", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = platform(calls, { [`PUT ${STORAGE}`]: [tooMany("0.01"), { body: "" }] });
    const attachments = await attach({ "report.pdf": "%PDF-1.7" });

    await run({ fetchImpl, attachments });

    expect(sent(calls).slice(0, 4)).toEqual([
      "POST https://app.example.com/api/uploads",
      `PUT ${STORAGE}/a?signature=s`,
      `PUT ${STORAGE}/a?signature=s`,
      "POST https://app.example.com/api/agents/@system/hello-world/run",
    ]);
    expect(calls.slice(1, 3).map(({ body }) => body)).toEqual(["%PDF-1.7", "%PDF-1.7"]);
  });

  it("says nothing of a wait under --json", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = platform(calls, {
      "POST /api/uploads": [tooMany("0.01"), taken("a", "application/pdf")],
    });
    const attachments = await attach({ "report.pdf": "%PDF-1.7" });

    await run({ fetchImpl, attachments, json: true });

    expect(launches(calls)).toHaveLength(1);
    expect(writers.stderr).toEqual([]);
  });

  for (const route of ["POST /api/uploads", `PUT ${STORAGE}`]) {
    for (const { name, refusal, waits } of [
      { name: "refused without a time to come back, at once", refusal: tooMany(), waits: false },
      { name: "delayed too many times in a row", refusal: tooMany("0.01"), waits: true },
      {
        name: "refused by an instance that is stopping, at once",
        refusal: { ...tooMany("0.01"), status: 503 },
        waits: false,
      },
    ]) {
      it(`does not launch on a file ${name}: ${route}`, async () => {
        const calls: FetchCall[] = [];
        const fetchImpl = platform(calls, { [route]: refusal });
        const attachments = await attach({ "report.pdf": "%PDF-1.7" });

        await expect(run({ fetchImpl, attachments })).rejects.toMatchObject({
          name: "RemoteRunError",
          message: expect.stringContaining(
            `Upload of ${join(dir, "report.pdf")} failed: ${refusal.status}`,
          ),
          hint: "Too many requests. Please try again shortly.",
        });
        const tries = sent(calls).filter((call, _, all) => call === all.at(-1)).length;
        expect(tries > 1).toBe(waits);
        expect(writers.stderr).toHaveLength(tries - 1);
        expect(launches(calls)).toEqual([]);
      });
    }
  }

  for (const { name, over, detail, refused } of [
    {
      name: "a file the platform does not take",
      over: (refusal: FetchResponseSpec) => ({
        "POST /api/uploads": [taken("a", "application/pdf"), refusal],
      }),
      detail: "size: Too small: expected number to be >0",
      refused: "notes.txt",
    },
    {
      name: "bytes the platform does not take",
      over: (refusal: FetchResponseSpec) => ({ [`PUT ${STORAGE}`]: refusal }),
      detail: "Content-Type 'text/plain' does not match signed 'application/pdf'",
      refused: "report.pdf",
    },
  ]) {
    it(`does not launch on ${name}: it names the file, with the platform's reason`, async () => {
      const calls: FetchCall[] = [];
      const refusal = { status: 400, contentType: "application/problem+json", body: { detail } };
      const attachments = await attach({ "report.pdf": "%PDF-1.7", "notes.txt": "hello" });

      await expect(
        run({ fetchImpl: platform(calls, over(refusal)), attachments }),
      ).rejects.toMatchObject({
        name: "RemoteRunError",
        message: expect.stringContaining(`Upload of ${join(dir, refused)} failed: 400`),
        hint: detail,
      });
      expect(launches(calls)).toEqual([]);
    });
  }

  it("names the file whose storage cannot be reached", async () => {
    const calls: FetchCall[] = [];
    const cause = new Error("Unable to connect");
    const fetchImpl = platform(calls, {}, () => {
      throw cause;
    });

    await expect(
      run({ fetchImpl, attachments: await attach({ "report.pdf": "%PDF-1.7" }) }),
    ).rejects.toMatchObject({ message: `Upload of ${join(dir, "report.pdf")} failed`, cause });
    expect(launches(calls)).toEqual([]);
  });

  it("cuts the upload in progress on a signal, and sends nothing after it", async () => {
    const calls: FetchCall[] = [];
    const ctrl = new AbortController();
    const fetchImpl = platform(calls, {}, ({ signal }) => {
      ctrl.abort(new Error("shutdown (SIGINT)"));
      signal?.throwIfAborted();
    });
    const attachments = await attach({ "report.pdf": "%PDF-1.7", "notes.txt": "hello" });

    await expect(run({ fetchImpl, attachments }, ctrl.signal)).rejects.toThrow(
      /^shutdown \(SIGINT\)$/,
    );
    expect(sent(calls)).toEqual(["POST https://app.example.com/api/uploads"]);
  });

  it("does not launch when the signal comes as the last upload ends", async () => {
    const calls: FetchCall[] = [];
    const ctrl = new AbortController();
    const fetchImpl = platform(calls, {}, () => ctrl.abort(new Error("shutdown (SIGINT)")));
    const attachments = await attach({ "report.pdf": "%PDF-1.7" });

    await expect(run({ fetchImpl, attachments }, ctrl.signal)).rejects.toThrow("shutdown (SIGINT)");
    expect(sent(calls)).toHaveLength(2);
  });

  it("ends a wait on a signal, and sends nothing after it", async () => {
    const calls: FetchCall[] = [];
    const ctrl = new AbortController();
    const fetchImpl = platform(calls, { "POST /api/uploads": tooMany("3600") });
    const attachments = await attach({ "report.pdf": "%PDF-1.7" });
    setTimeout(() => ctrl.abort(new Error("shutdown (SIGINT)")), 50);

    await expect(run({ fetchImpl, attachments }, ctrl.signal)).rejects.toThrow(
      /^shutdown \(SIGINT\)$/,
    );
    expect(sent(calls)).toEqual(["POST https://app.example.com/api/uploads"]);
  });

  for (const { name, wrong } of [
    { name: "a path that does not exist", wrong: () => join(dir, "missing.pdf") },
    { name: "a folder", wrong: () => dir },
  ]) {
    it(`refuses ${name}, naming it`, async () => {
      await writeFile(join(dir, "report.pdf"), "%PDF-1.7");
      await expect(readAttachments([join(dir, "report.pdf"), wrong()])).rejects.toThrow(
        `--attach ${wrong()} cannot be read.`,
      );
    });
  }

  it("refuses a file it may not read, naming it", async () => {
    if (process.getuid?.() === 0) return; // root bypasses unix perms
    const path = join(dir, "report.pdf");
    await writeFile(path, "%PDF-1.7", { mode: 0o000 });
    await expect(readAttachments([path])).rejects.toThrow(`--attach ${path} cannot be read.`);
  });
});

// #1830: a run that starts without a non-required integration says so.
describe("runRemote — launch warnings", () => {
  const WARNING = {
    field: "integrations.@appstrate/gmail",
    code: "not_connected",
    message: "Integration '@appstrate/gmail' is not connected",
  };
  function fetchWithWarning(): typeof fetch {
    return makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": {
          status: 201,
          body: { id: "run_test_1", warnings: [WARNING] },
        },
        "GET /api/runs/run_test_1": { status: 200, body: recordSummary() },
      },
      [],
    );
  }

  it("prints one ⚠ line per warning after the preamble", async () => {
    await runToTerminal(
      withCapturedWriters(buildBaseOpts({ fetchImpl: fetchWithWarning() })),
      new AbortController().signal,
    );
    expect(writers.stderr.join("")).toContain(
      "⚠ @appstrate/gmail: Integration '@appstrate/gmail' is not connected (not_connected)\n",
    );
  });

  it("carries the wire items on the --json triggered envelope", async () => {
    await runToTerminal(
      withCapturedWriters(buildBaseOpts({ fetchImpl: fetchWithWarning(), json: true })),
      new AbortController().signal,
    );
    const triggered = writers.stdout
      .join("")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type?: string; warnings?: unknown })
      .find((event) => event.type === "appstrate.remote.triggered");
    expect(triggered?.warnings).toEqual([WARNING]);
  });
});

describe("runRemote — scope headers", () => {
  it("sends no X-Space-Id / X-Org-Id when none is set: an API key pins its own", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": { status: 201, body: { id: "run_k" } },
        "GET /api/runs/run_k": { status: 200, body: recordSummary({ id: "run_k" }) },
      },
      calls,
    );

    const opts = withCapturedWriters(
      buildBaseOpts({ fetchImpl, spaceId: undefined, orgId: undefined }),
    );
    const outcome = await runToTerminal(opts, new AbortController().signal);
    expect(outcome.status).toBe("success");
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.headers["authorization"]).toBe("Bearer ask_test_key");
      expect(call.headers["x-space-id"]).toBeUndefined();
      expect(call.headers["x-org-id"]).toBeUndefined();
    }
  });
});

describe("runRemote — non-success terminals", () => {
  it("returns exit code 1 on `failed` status", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": { status: 201, body: { id: "run_f" } },
        "GET /api/runs/run_f": {
          status: 200,
          body: recordSummary({ id: "run_f", status: "failed", error: "boom" }),
        },
      },
      calls,
    );

    const opts = withCapturedWriters(buildBaseOpts({ fetchImpl }));
    const outcome = await runToTerminal(opts, new AbortController().signal);
    expect(outcome.status).toBe("failed");
    expect(outcome.exitCode).toBe(1);
    // Local sink renders failures as `[run failed] <message>` on stdout
    // (its writeStdout target). Same here for parity.
    expect(writers.stdout.join("")).toMatch(/\[run failed\] boom/);
  });

  it("returns exit code 1 on `timeout` status", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": { status: 201, body: { id: "run_t" } },
        "GET /api/runs/run_t": {
          status: 200,
          body: recordSummary({ id: "run_t", status: "timeout" }),
        },
      },
      calls,
    );

    const outcome = await runToTerminal(
      withCapturedWriters(buildBaseOpts({ fetchImpl })),
      new AbortController().signal,
    );
    expect(outcome.status).toBe("timeout");
    expect(outcome.exitCode).toBe(1);
  });

  it("returns an exit code of its own on `input_required`, with the question and where to answer it", async () => {
    const asks = {
      id: "1",
      turn_id: "run_q",
      kind: "message",
      role: "assistant",
      parts: [
        {
          type: "tool_call",
          id: "c1",
          name: "ask_user",
          arguments: { questions: [{ question: "Which mailbox?" }] },
          question: true,
        },
      ],
    };
    const asked = {
      id: "2",
      turn_id: "run_q",
      kind: "step",
      type: "question_asked",
      level: "info",
      data: { entry_id: "1", tool_call_id: "c1" },
    };
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": { status: 201, body: { id: "run_q" } },
        "GET /api/runs/run_q/transcript": [
          { body: { object: "list", data: [asks, asked], hasMore: false } },
          { body: { object: "list", data: [], hasMore: false } },
        ],
        "GET /api/runs/run_q": {
          status: 200,
          body: recordSummary({ id: "run_q", status: "input_required", result: null }),
        },
      },
      [],
    );
    const baseOpts = buildBaseOpts({ fetchImpl, outputPath: "/tmp/asks.json" });
    const outcome = await runToTerminal(
      withCapturedWriters(baseOpts),
      new AbortController().signal,
    );
    expect(outcome.exitCode).toBe(EXIT_INPUT_REQUIRED);
    const page = "/o/org_1/s/spc_1/agents/@system/hello-world/runs/run_q";
    expect(writers.stdout.join("")).toEndWith(
      `  1. Which mailbox?\n  Answer on the run's page: ${new URL(page, baseOpts.instance).href}\n`,
    );
    expect(JSON.parse(writers.files["/tmp/asks.json"]!)).toMatchObject({
      status: "input_required",
    });
  });
});

describe("runRemote — cancellation", () => {
  it("POSTs cancel on signal abort and continues until terminal", async () => {
    const calls: FetchCall[] = [];
    let recordHits = 0;
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": { status: 201, body: { id: "run_c" } },
        "GET /api/runs/run_c": [
          { status: 200, body: recordSummary({ id: "run_c", status: "running" }) },
          { status: 200, body: recordSummary({ id: "run_c", status: "running" }) },
          {
            status: 200,
            body: recordSummary({ id: "run_c", status: "cancelled", error: "Cancelled by user" }),
          },
        ],
        "POST /api/runs/run_c/cancel": { status: 200, body: { ok: true } },
      },
      calls,
    );

    const ctrl = new AbortController();
    // Wrap the fetch impl to abort after the first record poll, then let
    // the runner observe the cancellation on subsequent polls.
    const wrappedImpl = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const res = await fetchImpl(input, init);
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/runs/run_c") && (init?.method ?? "GET").toUpperCase() === "GET") {
        recordHits++;
        if (recordHits === 1) ctrl.abort();
      }
      return res;
    };
    const wrapped = wrappedImpl as unknown as typeof fetch;

    const outcome = await runToTerminal(
      withCapturedWriters(buildBaseOpts({ fetchImpl: wrapped })),
      ctrl.signal,
    );

    expect(outcome.status).toBe("cancelled");
    expect(outcome.exitCode).toBe(1);
    expect(outcome.kind).toBe("terminal");
    const cancelCalls = calls.filter((c) => c.method === "POST" && c.url.endsWith("/cancel"));
    expect(cancelCalls).toHaveLength(1);
  });

  it("does not double-fire cancel on repeated abort events", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": { status: 201, body: { id: "run_dc" } },
        "GET /api/runs/run_dc": {
          status: 200,
          body: recordSummary({ id: "run_dc", status: "cancelled" }),
        },
        "POST /api/runs/run_dc/cancel": { status: 200, body: { ok: true } },
      },
      calls,
    );

    const ctrl = new AbortController();
    ctrl.abort(); // already aborted before triggering
    await runRemote(withCapturedWriters(buildBaseOpts({ fetchImpl })), ctrl.signal);

    const cancelCalls = calls.filter((c) => c.method === "POST" && c.url.endsWith("/cancel"));
    expect(cancelCalls).toHaveLength(1);
  });
});

describe("runRemote — detach on signal (issue #1020)", () => {
  /**
   * Script a run that NEVER reaches a terminal status, so the only way
   * out of the poll loop is the detach path. The wrapped fetch aborts
   * after the first record poll — the same shape the cancel tests use.
   */
  function makeNeverTerminating(runId: string, calls: FetchCall[]): typeof fetch {
    return makeFetchImpl(
      {
        [`POST /api/agents/@system/hello-world/run`]: { status: 201, body: { id: runId } },
        [`GET /api/runs/${runId}`]: {
          status: 200,
          body: recordSummary({ id: runId, status: "running" }),
        },
        // Routed but never expected to be hit — an unrouted fetch would
        // throw and mask the assertion we actually care about.
        [`POST /api/runs/${runId}/cancel`]: { status: 200, body: { ok: true } },
      },
      calls,
    );
  }

  function abortAfterFirstRecordPoll(
    impl: typeof fetch,
    runId: string,
    ctrl: AbortController,
  ): typeof fetch {
    let recordHits = 0;
    const wrapped = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const res = await impl(input, init);
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith(`/api/runs/${runId}`) && (init?.method ?? "GET").toUpperCase() === "GET") {
        recordHits++;
        if (recordHits === 1) ctrl.abort();
      }
      return res;
    };
    return wrapped as unknown as typeof fetch;
  }

  it("does not cancel, prints the detach notice, writes no --output file", async () => {
    const calls: FetchCall[] = [];
    const ctrl = new AbortController();
    const fetchImpl = abortAfterFirstRecordPoll(
      makeNeverTerminating("run_d", calls),
      "run_d",
      ctrl,
    );

    const outcome = await runRemote(
      withCapturedWriters(
        buildBaseOpts({
          fetchImpl,
          onSignal: "detach",
          outputPath: "/tmp/appstrate-detach-should-not-exist.json",
        }),
      ),
      ctrl.signal,
    );

    expect(outcome.kind).toBe("detached");
    expect(outcome.runId).toBe("run_d");

    // The whole point of the issue: a healthy platform-side run survives.
    const cancelCalls = calls.filter((c) => c.method === "POST" && c.url.endsWith("/cancel"));
    expect(cancelCalls).toHaveLength(0);

    const stderr = writers.stderr.join("");
    expect(stderr).toContain("detached — run run_d is still running on https://app.example.com");
    expect(stderr).toContain("appstrate api GET /api/runs/run_d");
    // No fabricated terminal state: no finalize line, no output file.
    expect(writers.stdout.join("")).not.toMatch(/\[run (complete|failed)\]/);
    expect(Object.keys(writers.files)).toHaveLength(0);
  });

  it("--json emits exactly one appstrate.remote.detached envelope and no finalize", async () => {
    const calls: FetchCall[] = [];
    const ctrl = new AbortController();
    const fetchImpl = abortAfterFirstRecordPoll(
      makeNeverTerminating("run_dj", calls),
      "run_dj",
      ctrl,
    );

    const outcome = await runRemote(
      withCapturedWriters(buildBaseOpts({ fetchImpl, json: true, onSignal: "detach" })),
      ctrl.signal,
    );

    expect(outcome.kind).toBe("detached");
    const envelopes = writers.stdout
      .join("")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { type?: string; runId?: string; instance?: string });
    const detached = envelopes.filter((e) => e.type === "appstrate.remote.detached");
    expect(detached).toHaveLength(1);
    expect(detached[0]).toEqual({
      type: "appstrate.remote.detached",
      runId: "run_dj",
      instance: "https://app.example.com",
    });
    // Pairs with the kickoff envelope, and nothing claims a result.
    expect(envelopes.filter((e) => e.type === "appstrate.remote.triggered")).toHaveLength(1);
    expect(envelopes.some((e) => e.type === "appstrate.finalize")).toBe(false);
    expect(writers.stderr.join("")).toBe("");
  });

  it("detaches without polling at all when the signal already fired", async () => {
    // A supervisor can reap the process while the trigger POST is still
    // in flight: the run exists server-side, the CLI must let go without
    // opening the tail loop (and without cancelling).
    const calls: FetchCall[] = [];
    const ctrl = new AbortController();
    ctrl.abort();
    const fetchImpl = makeNeverTerminating("run_da", calls);

    const outcome = await runRemote(
      withCapturedWriters(buildBaseOpts({ fetchImpl, onSignal: "detach" })),
      ctrl.signal,
    );

    expect(outcome.kind).toBe("detached");
    expect(calls.filter((c) => c.method === "POST" && c.url.endsWith("/cancel"))).toHaveLength(0);
    expect(calls.filter((c) => c.url.endsWith("/api/runs/run_da"))).toHaveLength(0);
  });
});

describe("runRemote — error paths", () => {
  it("throws RemoteRunError with hint on 401", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": {
          status: 401,
          body: { detail: "Unauthorized" },
        },
      },
      calls,
    );

    const opts = withCapturedWriters(buildBaseOpts({ fetchImpl }));
    await expect(runRemote(opts, new AbortController().signal)).rejects.toMatchObject({
      name: "RemoteRunError",
      status: 401,
    });

    try {
      await runRemote(opts, new AbortController().signal);
    } catch (err) {
      if (!(err instanceof RemoteRunError)) throw err;
      expect(err.hint).toMatch(/agents:run/);
    }
  });

  it("throws RemoteRunError on 404 with agent-not-found hint", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/missing/run": {
          status: 404,
          body: { detail: "Agent not found" },
        },
      },
      calls,
    );

    const opts = withCapturedWriters(buildBaseOpts({ fetchImpl, name: "missing" }));
    try {
      await runRemote(opts, new AbortController().signal);
      throw new Error("expected throw");
    } catch (err) {
      if (!(err instanceof RemoteRunError)) throw err;
      expect(err.hint).toMatch(/not found/);
    }
  });

  it("lists the items of a 409 missing_integration_connection in the hint", async () => {
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": {
          status: 409,
          contentType: "application/problem+json",
          body: {
            code: "missing_integration_connection",
            errors: [
              {
                field: "integrations.@appstrate/gmail",
                code: "not_connected",
                message: "Integration '@appstrate/gmail' is not connected",
              },
              { field: "integrations.@appstrate/clickup", code: "must_choose_connection" },
            ],
          },
        },
      },
      [],
    );

    const err = await runRemote(
      withCapturedWriters(buildBaseOpts({ fetchImpl })),
      new AbortController().signal,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RemoteRunError);
    expect((err as RemoteRunError).hint).toBe(
      "the launch was refused:\n" +
        "  @appstrate/gmail: Integration '@appstrate/gmail' is not connected (not_connected)\n" +
        "  @appstrate/clickup: must_choose_connection (must_choose_connection)",
    );
  });

  it("gives the platform's own reason for any other refusal", async () => {
    const detail =
      "Agent '@system/hello-world' needs a message to start: send `message`, with a `text`.";
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": {
          status: 400,
          contentType: "application/problem+json",
          body: { code: "message_required", detail },
        },
      },
      [],
    );

    await expect(
      runRemote(withCapturedWriters(buildBaseOpts({ fetchImpl })), new AbortController().signal),
    ).rejects.toMatchObject({ name: "RemoteRunError", status: 400, hint: detail });
  });

  it("throws RemoteRunError when trigger response lacks an id", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": {
          status: 201,
          body: { somethingElse: true },
        },
      },
      calls,
    );

    await expect(
      runRemote(withCapturedWriters(buildBaseOpts({ fetchImpl })), new AbortController().signal),
    ).rejects.toMatchObject({ name: "RemoteRunError" });
  });
});

describe("runRemote — record-poll cadence", () => {
  it("fetches the run record once per tick and stops at the terminal one", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": { status: 201, body: { id: "run_quiet" } },
        "GET /api/runs/run_quiet": [
          { status: 200, body: recordSummary({ id: "run_quiet", status: "running" }) },
          { status: 200, body: recordSummary({ id: "run_quiet", status: "running" }) },
          { status: 200, body: recordSummary({ id: "run_quiet", status: "success" }) },
        ],
      },
      calls,
    );

    const outcome = await runToTerminal(
      withCapturedWriters(buildBaseOpts({ fetchImpl })),
      new AbortController().signal,
    );

    expect(outcome.status).toBe("success");
    // The terminal record is the final one: no refetch after the loop.
    const recordCalls = calls.filter(
      (c) => c.method === "GET" && c.url.endsWith("/api/runs/run_quiet"),
    );
    expect(recordCalls).toHaveLength(3);
  });
});

describe("runRemote — trigger response shape", () => {
  it("rejects a 201 response that is not a JSON object", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": {
          status: 201,
          contentType: "text/plain",
          body: "ok",
        },
      },
      calls,
    );

    try {
      await runRemote(
        withCapturedWriters(buildBaseOpts({ fetchImpl })),
        new AbortController().signal,
      );
      throw new Error("expected throw");
    } catch (err) {
      if (!(err instanceof RemoteRunError)) throw err;
      expect(err.message).toMatch(/non-JSON|missing/i);
    }
  });

  it("rejects a 201 response where id is not a string", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": {
          status: 201,
          body: { id: 12345 },
        },
      },
      calls,
    );

    try {
      await runRemote(
        withCapturedWriters(buildBaseOpts({ fetchImpl })),
        new AbortController().signal,
      );
      throw new Error("expected throw");
    } catch (err) {
      if (!(err instanceof RemoteRunError)) throw err;
      expect(err.message).toMatch(/`id`/);
      expect(err.hint).toBeDefined();
    }
  });

  it("rejects a 201 response with empty-string id", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": {
          status: 201,
          body: { id: "" },
        },
      },
      calls,
    );

    try {
      await runRemote(
        withCapturedWriters(buildBaseOpts({ fetchImpl })),
        new AbortController().signal,
      );
      throw new Error("expected throw");
    } catch (err) {
      if (!(err instanceof RemoteRunError)) throw err;
      expect(err.message).toMatch(/`id`/);
    }
  });
});

describe("runRemote — trigger retry on transient 5xx", () => {
  // The trigger POST is the one fetch in the runner that we cannot afford
  // to lose to a transient backend hiccup — failing it propagates to
  // `exitWithError` and the user sees an unhelpful "Trigger failed: 503"
  // when the next attempt would have succeeded. The retry uses fixed
  // backoffs and is bounded; the Idempotency-Key (when set) makes a retry
  // semantically equivalent to a single call.
  it("retries on 503 and succeeds on the second attempt", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": [
          { status: 503, body: { error: "service unavailable" } },
          { status: 201, body: { id: "run_retry_1" } },
        ],
        "GET /api/runs/run_retry_1": {
          status: 200,
          body: recordSummary({ id: "run_retry_1", status: "success" }),
        },
      },
      calls,
    );

    const outcome = await runToTerminal(
      withCapturedWriters(buildBaseOpts({ fetchImpl })),
      new AbortController().signal,
    );
    expect(outcome.runId).toBe("run_retry_1");
    expect(outcome.status).toBe("success");
    // Two trigger POSTs: the 503 and the successful retry.
    const triggerCalls = calls.filter((c) => c.method === "POST" && c.url.endsWith("/run"));
    expect(triggerCalls).toHaveLength(2);
  });

  it("retries on 502 and 504 too", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": [
          { status: 502, body: { error: "bad gateway" } },
          { status: 504, body: { error: "gateway timeout" } },
          { status: 201, body: { id: "run_retry_2" } },
        ],
        "GET /api/runs/run_retry_2": {
          status: 200,
          body: recordSummary({ id: "run_retry_2", status: "success" }),
        },
      },
      calls,
    );

    const outcome = await runToTerminal(
      withCapturedWriters(buildBaseOpts({ fetchImpl })),
      new AbortController().signal,
    );
    expect(outcome.runId).toBe("run_retry_2");
  });

  it("gives up after the configured retry budget is exhausted", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        // The same 503 response is repeated for every attempt — the
        // queue with a single entry is replayed indefinitely by the
        // test harness. The runner caps at 3 total attempts (initial +
        // 2 retries from TRANSIENT_RETRY_DELAYS_MS).
        "POST /api/agents/@system/hello-world/run": {
          status: 503,
          body: { error: "service unavailable" },
        },
      },
      calls,
    );

    await expect(
      runRemote(withCapturedWriters(buildBaseOpts({ fetchImpl })), new AbortController().signal),
    ).rejects.toMatchObject({ name: "RemoteRunError", status: 503 });
    const triggerCalls = calls.filter((c) => c.method === "POST" && c.url.endsWith("/run"));
    // Initial attempt + 2 retries = 3 total.
    expect(triggerCalls).toHaveLength(3);
  });

  it("does NOT retry on 4xx (auth, not-found, validation are not transient)", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": {
          status: 401,
          body: { detail: "Unauthorized" },
        },
      },
      calls,
    );

    await expect(
      runRemote(withCapturedWriters(buildBaseOpts({ fetchImpl })), new AbortController().signal),
    ).rejects.toMatchObject({ name: "RemoteRunError", status: 401 });
    // Only a single attempt — 4xx is not retried.
    const triggerCalls = calls.filter((c) => c.method === "POST" && c.url.endsWith("/run"));
    expect(triggerCalls).toHaveLength(1);
  });
});

describe("runRemote — record-poll resilience", () => {
  // A transient 5xx on the run-record refresh used to crash the whole
  // runner — losing any in-flight cancellation. The runner warns and
  // retries on the next tick, so a momentary network blip never aborts an
  // otherwise-successful run.
  it("ignores a transient 500 on the record poll and reaches terminal on retry", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = makeFetchImpl(
      {
        "POST /api/agents/@system/hello-world/run": { status: 201, body: { id: "run_rec_5xx" } },
        "GET /api/runs/run_rec_5xx": [
          // First poll fails — the runner must NOT crash.
          { status: 500, body: { error: "transient" } },
          // Subsequent polls succeed and the run terminates normally.
          { status: 200, body: recordSummary({ id: "run_rec_5xx", status: "success" }) },
        ],
      },
      calls,
    );

    const outcome = await runToTerminal(
      withCapturedWriters(buildBaseOpts({ fetchImpl })),
      new AbortController().signal,
    );
    expect(outcome.status).toBe("success");
    // The transient failure should have surfaced as a stderr warning so
    // the user understands why finalization briefly stalled.
    const stderr = writers.stderr.join("");
    expect(stderr).toMatch(/run record refresh failed/);
  });
});

// ---------------------------------------------------------------------------
// writeStderr injection (issue #1180)
// ---------------------------------------------------------------------------
//
// `runRemote` resolves `opts.writeStderr` for its own status lines and hands
// it to the console sink it builds, whose `error` / `warning` steps go to
// stderr. Nothing may fall back to the global `process.stderr.write`.

describe("runRemote — writeStderr injection", () => {
  it("writes nothing to the real stderr when writeStderr is injected", async () => {
    // In-process assertions can only show the lines reached the injected
    // writer; they cannot show they did NOT also reach the global stream —
    // observing that would mean reassigning `process.stderr.write`, the exact
    // pattern issue #1180 retires. A child process owns a stderr no other
    // suite writes to, so an empty one is real evidence. The preamble echoed
    // back on stdout is the positive control: without it an empty child
    // stderr would also be what a run that wrote nothing produced.
    const runner = JSON.stringify(`${import.meta.dir}/../src/commands/run/remote-runner.ts`);
    const record = JSON.stringify(recordSummary({ id: "run_adv", status: "success" }));
    const child = await runIsolated(`
      const { runRemote } = await import(${runner});
      const json = (body, status) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "Content-Type": "application/json" },
        });
      const err = [];
      await runRemote(
        {
          instance: "https://app.example.com",
          bearerToken: "ask_test_key",
          spaceId: "spc_1",
          orgId: "org_1",
          scope: "@system",
          name: "hello-world",
          input: {},
          json: false,
          bundleLabel: "@system/hello-world",
          pollIntervalMs: 1,
          fetchImpl: (_input, init) => {
            if ((init?.method ?? "GET").toUpperCase() === "POST") return json({ id: "run_adv" }, 201);
            return json(${record}, 200);
          },
          writeStdout: () => {},
          writeStderr: (chunk) => err.push(chunk),
        },
        new AbortController().signal,
      );
      process.stdout.write("CAPTURED:" + err.join(""));
    `);

    expect(child.exitCode).toBe(0);
    expect(child.stdout).toContain("CAPTURED:");
    expect(child.stdout).toContain("→ running @system/hello-world");
    expect(child.stderr).toBe("");
  });
});
