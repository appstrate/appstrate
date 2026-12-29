// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

import { describe, it, expect, beforeEach, afterEach, afterAll } from "bun:test";
import { HttpSink, sameOriginRunUrl } from "../../src/sinks/http-sink.ts";
import { verify } from "../../src/events/signing.ts";
import {
  RUNNER_PROTOCOL_HEADER,
  RUNNER_PROTOCOL_VERSION,
} from "../../src/events/runner-protocol.ts";
import type { RunEvent } from "@afps-spec/types";
import type { TerminalRunResult } from "../../src/types/run-result.ts";

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

interface ServerContext {
  url: string;
  finalizeUrl: string;
  received: CapturedRequest[];
  shutdown: () => void;
  /** When non-zero, the N first requests fail with this status. */
  setTransientFailures: (n: number, status: number) => void;
}

function startTestServer(): ServerContext {
  const received: CapturedRequest[] = [];
  let failuresRemaining = 0;
  let failureStatus = 500;

  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      const body = await req.text();
      received.push({
        url: url.pathname,
        method: req.method,
        headers: Object.fromEntries(req.headers as unknown as Iterable<[string, string]>),
        body,
      });
      if (failuresRemaining > 0) {
        failuresRemaining -= 1;
        return new Response("fail", { status: failureStatus });
      }
      return new Response("ok", { status: 200 });
    },
  });

  const port = server.port;
  return {
    url: `http://localhost:${port}/events`,
    finalizeUrl: `http://localhost:${port}/events/finalize`,
    received,
    shutdown: () => server.stop(true),
    setTransientFailures: (n: number, status: number) => {
      failuresRemaining = n;
      failureStatus = status;
    },
  };
}

const RUN_SECRET = "test-secret-k9rdqs";
const SAMPLE_EVENT: RunEvent = {
  type: "@my-org/audit.logged",
  timestamp: 1714000000000,
  runId: "run_http_test",
  content: "sent via http sink",
};
const SAMPLE_RESULT: TerminalRunResult = {
  output: { text: "sent via http sink" },
  status: "success",
  usage: { input_tokens: 3, output_tokens: 2 },
};

describe("HttpSink", () => {
  let server: ServerContext;

  beforeEach(() => {
    server = startTestServer();
  });

  afterEach(() => {
    server.shutdown();
  });

  it("posts a signed CloudEvent for each event", async () => {
    const sink = new HttpSink({
      url: server.url,
      finalizeUrl: server.finalizeUrl,
      runSecret: RUN_SECRET,
      generateId: () => "id_0001",
      now: () => 1714000000000,
    });

    await sink.handle(SAMPLE_EVENT);

    expect(server.received).toHaveLength(1);
    const req = server.received[0]!;
    expect(req.method).toBe("POST");
    expect(req.headers["content-type"]).toBe("application/cloudevents+json");
    expect(req.headers["webhook-id"]).toBe("id_0001");
    expect(req.headers["webhook-timestamp"]).toBe("1714000000");
    expect(req.headers[RUNNER_PROTOCOL_HEADER.toLowerCase()]).toBe(RUNNER_PROTOCOL_VERSION);

    const verified = verify({
      msgId: req.headers["webhook-id"]!,
      timestampSec: parseInt(req.headers["webhook-timestamp"]!, 10),
      body: req.body,
      secret: RUN_SECRET,
      signatureHeader: req.headers["webhook-signature"]!,
      nowSec: 1714000000,
    });
    expect(verified).toEqual({ ok: true });

    const cloudEvent = JSON.parse(req.body);
    expect(cloudEvent.specversion).toBe("1.0");
    expect(cloudEvent.type).toBe("@my-org/audit.logged");
    expect(cloudEvent.source).toBe("/afps/runs/run_http_test");
    expect(cloudEvent.id).toBe("id_0001");
    // First emitted event is sequence=1. The platform's ingestion endpoint
    // accepts only `sequence === run.lastEventSequence + 1` and the column
    // defaults to 0 — any off-by-one here drops the first event silently.
    expect(cloudEvent.sequence).toBe(1);
    expect(cloudEvent.data).toEqual({ content: "sent via http sink" });
  });

  it("increments the sequence extension monotonically across events starting at 1", async () => {
    const sink = new HttpSink({
      url: server.url,
      finalizeUrl: server.finalizeUrl,
      runSecret: RUN_SECRET,
      generateId: () => "id",
      now: () => 1714000000000,
    });

    await sink.handle(SAMPLE_EVENT);
    await sink.handle({ ...SAMPLE_EVENT, content: "second" });
    await sink.handle({ ...SAMPLE_EVENT, content: "third" });

    expect(server.received).toHaveLength(3);
    expect(JSON.parse(server.received[0]!.body).sequence).toBe(1);
    expect(JSON.parse(server.received[1]!.body).sequence).toBe(2);
    expect(JSON.parse(server.received[2]!.body).sequence).toBe(3);
  });

  it("forwards third-party event types verbatim as the CloudEvent type", async () => {
    const sink = new HttpSink({
      url: server.url,
      finalizeUrl: server.finalizeUrl,
      runSecret: RUN_SECRET,
      generateId: () => "id",
      now: () => 1714000000000,
    });

    await sink.handle({
      type: "@my-org/audit.logged",
      timestamp: 1714000000000,
      runId: "run_x",
      actor: "u_1",
    });

    const cloudEvent = JSON.parse(server.received[0]!.body);
    expect(cloudEvent.type).toBe("@my-org/audit.logged");
    expect(cloudEvent.data).toEqual({ actor: "u_1" });
  });

  it("posts the aggregated result to the finalize URL", async () => {
    const sink = new HttpSink({
      url: server.url,
      finalizeUrl: server.finalizeUrl,
      runSecret: RUN_SECRET,
      generateId: () => "id_final",
      now: () => 1714000000000,
    });

    await sink.finalize(SAMPLE_RESULT);

    expect(server.received).toHaveLength(1);
    const req = server.received[0]!;
    expect(req.url).toBe("/events/finalize");
    expect(req.headers[RUNNER_PROTOCOL_HEADER.toLowerCase()]).toBe(RUNNER_PROTOCOL_VERSION);
    expect(JSON.parse(req.body)).toEqual({ ...SAMPLE_RESULT, lastSequence: 0 });
  });

  it("states the last sequence it handed out, whether that event was delivered or not", async () => {
    const sink = new HttpSink({
      url: server.url,
      finalizeUrl: server.finalizeUrl,
      runSecret: RUN_SECRET,
    });
    await sink.handle(SAMPLE_EVENT);
    server.setTransientFailures(1, 400);
    await expect(sink.handle(SAMPLE_EVENT)).rejects.toThrow();

    await sink.finalize(SAMPLE_RESULT);

    expect(JSON.parse(server.received.at(-1)!.body).lastSequence).toBe(2);
  });

  it("retries transient 5xx errors with exponential backoff", async () => {
    server.setTransientFailures(2, 503);

    const sink = new HttpSink({
      url: server.url,
      finalizeUrl: server.finalizeUrl,
      runSecret: RUN_SECRET,
      initialBackoffMs: 5,
      maxBackoffMs: 20,
      maxAttempts: 4,
    });

    await sink.handle(SAMPLE_EVENT);

    expect(server.received).toHaveLength(3); // 2 failures + 1 success
  });

  it("retries 429 rate-limit responses", async () => {
    server.setTransientFailures(1, 429);

    const sink = new HttpSink({
      url: server.url,
      finalizeUrl: server.finalizeUrl,
      runSecret: RUN_SECRET,
      initialBackoffMs: 5,
      maxAttempts: 3,
    });

    await sink.handle(SAMPLE_EVENT);

    expect(server.received).toHaveLength(2);
  });

  it("does NOT retry on non-429 4xx errors", async () => {
    server.setTransientFailures(5, 400);

    const sink = new HttpSink({
      url: server.url,
      finalizeUrl: server.finalizeUrl,
      runSecret: RUN_SECRET,
      initialBackoffMs: 5,
      maxAttempts: 4,
    });

    await expect(sink.handle(SAMPLE_EVENT)).rejects.toThrow(/non-retryable 400/);
    expect(server.received).toHaveLength(1);
  });

  it("surfaces problem+json code/detail in non-retryable error message", async () => {
    // Spin up a one-off server that returns a 410 RFC 9457 envelope —
    // the platform's actual error shape on a closed sink. The test
    // confirms the CLI gets a self-explanatory error message instead
    // of a bare "410 Gone".
    const probeServer = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(
          JSON.stringify({
            type: "about:blank",
            title: "Gone",
            status: 410,
            code: "run_sink_closed",
            detail: "run run_xyz sink was closed at 2026-04-27T17:30:00.000Z",
          }),
          { status: 410, headers: { "content-type": "application/problem+json" } },
        ),
    });

    try {
      const sink = new HttpSink({
        url: `http://localhost:${probeServer.port}/events`,
        finalizeUrl: `http://localhost:${probeServer.port}/events/finalize`,
        runSecret: RUN_SECRET,
        initialBackoffMs: 5,
        maxAttempts: 2,
      });

      await expect(sink.handle(SAMPLE_EVENT)).rejects.toThrow(/run_sink_closed.*sink was closed/);
    } finally {
      probeServer.stop(true);
    }
  });

  it("falls back to raw body preview when error response is not JSON", async () => {
    const probeServer = Bun.serve({
      port: 0,
      fetch: () => new Response("upstream timeout — try again later", { status: 410 }),
    });

    try {
      const sink = new HttpSink({
        url: `http://localhost:${probeServer.port}/events`,
        finalizeUrl: `http://localhost:${probeServer.port}/events/finalize`,
        runSecret: RUN_SECRET,
        initialBackoffMs: 5,
        maxAttempts: 2,
      });

      await expect(sink.handle(SAMPLE_EVENT)).rejects.toThrow(/upstream timeout/);
    } finally {
      probeServer.stop(true);
    }
  });

  it("truncates oversized error bodies to keep log lines scannable", async () => {
    const huge = "x".repeat(10_000);
    const probeServer = Bun.serve({
      port: 0,
      fetch: () => new Response(huge, { status: 400 }),
    });

    try {
      const sink = new HttpSink({
        url: `http://localhost:${probeServer.port}/events`,
        finalizeUrl: `http://localhost:${probeServer.port}/events/finalize`,
        runSecret: RUN_SECRET,
        initialBackoffMs: 5,
        maxAttempts: 2,
      });

      const err = await sink.handle(SAMPLE_EVENT).then(
        () => null,
        (e: Error) => e,
      );
      expect(err).not.toBeNull();
      // Bounded: should NOT contain the full 10k-char body — cap is ~512.
      expect(err!.message.length).toBeLessThan(1500);
      expect(err!.message).toContain("…");
    } finally {
      probeServer.stop(true);
    }
  });

  it("throws after exhausting all attempts", async () => {
    server.setTransientFailures(10, 500);

    const sink = new HttpSink({
      url: server.url,
      finalizeUrl: server.finalizeUrl,
      runSecret: RUN_SECRET,
      initialBackoffMs: 5,
      maxAttempts: 2,
    });

    await expect(sink.handle(SAMPLE_EVENT)).rejects.toThrow(/retryable 500/);
    expect(server.received).toHaveLength(2);
  });

  it("posts the result, as plain JSON, to the finalize URL", async () => {
    const sink = new HttpSink({
      url: server.url,
      finalizeUrl: `${new URL(server.url).origin}/custom-done`,
      runSecret: RUN_SECRET,
    });

    await sink.handle(SAMPLE_EVENT);
    await sink.finalize(SAMPLE_RESULT);

    expect(server.received.map((r) => [r.url, r.headers["content-type"]])).toEqual([
      ["/events", "application/cloudevents+json"],
      ["/custom-done", "application/json"],
    ]);
  });

  it("emits a W3C traceparent header on every request", async () => {
    const sink = new HttpSink({
      url: server.url,
      finalizeUrl: server.finalizeUrl,
      runSecret: RUN_SECRET,
    });

    await sink.handle(SAMPLE_EVENT);
    await sink.handle({ ...SAMPLE_EVENT, content: "second" });
    await sink.finalize(SAMPLE_RESULT);

    const headers = server.received.map((r) => r.headers["traceparent"]);
    for (const h of headers) {
      expect(h).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/);
    }
  });

  it("keeps the trace-id constant across event/finalize, refreshes span-id per request", async () => {
    const sink = new HttpSink({
      url: server.url,
      finalizeUrl: server.finalizeUrl,
      runSecret: RUN_SECRET,
    });

    await sink.handle(SAMPLE_EVENT);
    await sink.handle({ ...SAMPLE_EVENT, content: "second" });
    await sink.finalize(SAMPLE_RESULT);

    const parsed = server.received.map((r) => {
      const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(
        r.headers["traceparent"]!,
      );
      return { traceId: match![1], spanId: match![2], flags: match![3] };
    });

    // Trace-id constant.
    expect(new Set(parsed.map((p) => p.traceId)).size).toBe(1);
    // Span-id distinct per request.
    expect(new Set(parsed.map((p) => p.spanId)).size).toBe(parsed.length);
  });

  it("inherits the trace-id when a parent traceparent is supplied", async () => {
    const parent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    const sink = new HttpSink({
      url: server.url,
      finalizeUrl: server.finalizeUrl,
      runSecret: RUN_SECRET,
      traceparent: parent,
    });

    await sink.handle(SAMPLE_EVENT);

    const sent = server.received[0]!.headers["traceparent"]!;
    const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(sent);
    expect(match).not.toBeNull();
    expect(match![1]).toBe("0af7651916cd43dd8448eb211c80319c");
    // Span-id refreshed — never echo back the parent.
    expect(match![2]).not.toBe("b7ad6b7169203331");
    expect(match![3]).toBe("01");
  });

  it("falls back to a fresh trace when the parent traceparent is malformed", async () => {
    const sink = new HttpSink({
      url: server.url,
      finalizeUrl: server.finalizeUrl,
      runSecret: RUN_SECRET,
      traceparent: "garbage",
    });

    await sink.handle(SAMPLE_EVENT);

    const sent = server.received[0]!.headers["traceparent"]!;
    expect(sent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    // Not the all-zero forbidden value.
    expect(sent).not.toContain("00000000000000000000000000000000");
  });
});

describe("HttpSink.abort", () => {
  const silent = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
  const silentUrl = `http://localhost:${silent.port}/events`;
  afterAll(() => silent.stop(true));

  it("rejects a request the platform never answers with the abort reason", async () => {
    const sink = new HttpSink({ url: silentUrl, finalizeUrl: silentUrl, runSecret: RUN_SECRET });
    const pending = sink.finalize(SAMPLE_RESULT);
    setTimeout(() => sink.abort(new Error("gave up")), 20);
    await expect(pending).rejects.toThrow("gave up");
  });

  it("cuts a retry backoff short", async () => {
    const server = startTestServer();
    try {
      server.setTransientFailures(10, 503);
      const sink = new HttpSink({
        url: server.url,
        finalizeUrl: server.finalizeUrl,
        runSecret: RUN_SECRET,
        initialBackoffMs: 60_000,
      });
      const pending = sink.handle(SAMPLE_EVENT);
      while (server.received.length === 0) await Bun.sleep(5);
      const started = performance.now();
      sink.abort(new Error("gave up"));
      await expect(pending).rejects.toThrow("gave up");
      expect(performance.now() - started).toBeLessThan(1_000);
    } finally {
      server.shutdown();
    }
  });

  it("leaves nothing that keeps the process alive", async () => {
    const module = JSON.stringify(`${import.meta.dir}/../../src/sinks/http-sink.ts`);
    const started = performance.now();
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { HttpSink } = await import(${module});
         const sink = new HttpSink({ url: ${JSON.stringify(silentUrl)}, finalizeUrl: ${JSON.stringify(silentUrl)}, runSecret: "s" });
         const pending = sink.finalize({ status: "failed" }).catch((err) => console.log(err.message));
         setTimeout(() => sink.abort(new Error("gave up")), 50);
         await pending;`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    expect(stdout).toBe("gave up\n");
    expect(exitCode).toBe(0);
    expect(performance.now() - started).toBeLessThan(5_000);
  }, 15_000);
});

describe("sameOriginRunUrl", () => {
  const origin = "https://gateway.test/rewrite/events-stream";

  it("accepts any path of the run's origin", () => {
    const link = "https://gateway.test/other/mcp?run=123";
    expect(sameOriginRunUrl(origin, link, "mcp")).toBe(link);
  });

  it("refuses another origin and a URL carrying user info", () => {
    for (const link of ["https://another.test/secret", "https://actor@gateway.test/secret"]) {
      expect(() => sameOriginRunUrl(origin, link, "mcp")).toThrow("Invalid mcp service URL");
    }
  });
});
