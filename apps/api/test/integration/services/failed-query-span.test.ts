// SPDX-License-Identifier: Apache-2.0

/** What a trace says of a query the database refuses: why it failed, never what it was writing. */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { db } from "@appstrate/db/client";
import { transcriptEntries } from "@appstrate/db/schema";
import {
  _resetObservabilityForTesting,
  initObservability,
  runWithSpan,
  shutdownObservability,
} from "../../../../../packages/module-observability/src/otel.ts";

const TEXT = 'the "words" of a person,\nover two lines';

interface OtlpAttribute {
  key: string;
  value: { stringValue?: string };
}

interface OtlpSpan {
  name: string;
  status: { message?: string };
  attributes: OtlpAttribute[];
  events: { attributes: OtlpAttribute[] }[];
}

const valueOf = (attributes: OtlpAttribute[], key: string) =>
  attributes.find((attribute) => attribute.key === key)?.value.stringValue;

describe("a span whose query fails", () => {
  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  /** The trace exports a collector received, as sent. */
  let traces: string[];
  let collector: ReturnType<typeof Bun.serve>;

  beforeEach(async () => {
    traces = [];
    collector = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = await request.text();
        if (new URL(request.url).pathname === "/v1/traces") traces.push(body);
        return Response.json({});
      },
    });
    await _resetObservabilityForTesting();
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = collector.url.href;
    await initObservability({ enabled: true });
  });

  afterEach(async () => {
    await _resetObservabilityForTesting();
    if (endpoint === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = endpoint;
    await collector.stop(true);
  });

  /** No such organization: the foreign key refuses the row. */
  const refusedWrite = async () => {
    await db.insert(transcriptEntries).values({
      orgId: crypto.randomUUID(),
      runId: "run_none",
      turnId: "run_none",
      kind: "message",
      entry: { kind: "message", role: "user", parts: [{ type: "text", text: TEXT }] } as never,
    });
  };

  it("exports the statement, the cause and the frames, and no parameter of the query", async () => {
    const thrown = await runWithSpan("run.outer", {}, () =>
      runWithSpan("run.write", {}, refusedWrite),
    ).then(
      () => null,
      (err: unknown) => err as Error,
    );
    await shutdownObservability();

    // The caller still gets the error as it was thrown.
    expect(thrown!.message).toContain("of a person");
    expect(traces.join()).not.toContain("of a person");
    const spans = traces
      .map(
        (body) => JSON.parse(body) as { resourceSpans: { scopeSpans: { spans: OtlpSpan[] }[] }[] },
      )
      .flatMap((sent) => sent.resourceSpans)
      .flatMap((resource) => resource.scopeSpans)
      .flatMap((scope) => scope.spans);
    expect(spans.map((span) => span.name)).toEqual(["run.write", "run.outer"]);
    for (const { status, events, attributes } of spans) {
      expect(valueOf(attributes, "error.type")).toBe("DrizzleQueryError");
      expect(events).toHaveLength(1);
      const exception = events[0]!.attributes;
      for (const message of [status.message, valueOf(exception, "exception.message")]) {
        expect(message).toContain('insert into "transcript_entries"');
        expect(message).toContain("violates foreign key constraint");
      }
      expect(valueOf(exception, "exception.stacktrace")).toMatch(/\n\s+at /);
    }
  });
});
