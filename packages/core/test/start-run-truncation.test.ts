// SPDX-License-Identifier: Apache-2.0

/**
 * B5/D4 — a huge run result is truncated with a pointer, never silently.
 *
 * The contract under test:
 *   - the threshold is 32 KB of SERIALIZED result, and it is a strict overrun
 *     (a payload landing exactly on the limit passes through untouched);
 *   - what survives is a USABLE head — enough to answer in the median case —
 *     plus `truncated: true` and the run id the whole result can be read from;
 *   - truncation is UNCONDITIONAL: it depends on nothing the platform had to
 *     write first, because the full payload is already durable in `runs.result`
 *     and `getRun` returns it. An earlier revision copied the payload into a
 *     dedicated file and skipped truncating whenever that best-effort copy
 *     was missing — i.e. the guard stopped guarding exactly when a result was
 *     big enough to matter. These tests pin the absence of that hole.
 */

import { describe, expect, it } from "bun:test";
import {
  RUN_RESULT_INLINE_MAX_BYTES,
  startRunStepsWithFiles,
  truncateStartRunPayload,
  type StartRunFile,
} from "../src/start-run-client.ts";

/**
 * A `{ output: { text } }` result whose JSON serialization is EXACTLY
 * `bytes` long — so the boundary can be probed one byte either side of the cap.
 */
function resultOfExactlyBytes(bytes: number): { output: { text: string } } {
  const envelope = JSON.stringify({ output: { text: "" } }).length;
  return { output: { text: "x".repeat(bytes - envelope) } };
}

const reportFile: StartRunFile = {
  id: "file_report001",
  uri: "appfile://file_report001",
  name: "report.html",
  mime: "text/html",
  size: 22_846,
};

describe("truncateStartRunPayload", () => {
  it("tells the reader how to read the rest with the tool it has", () => {
    const payload = { id: "run_1", result: { text: "x".repeat(RUN_RESULT_INLINE_MAX_BYTES) } };
    expect(truncateStartRunPayload(payload).message).toContain("call `getRun` to read it");
    const told = truncateStartRunPayload(payload, "open it with `read_resource`").message;
    expect(told).toContain("open it with `read_resource`");
    expect(told).not.toContain("getRun");
  });

  const base = { id: "run_1", packageId: "@acme/writer", status: "success", done: true };

  it("leaves a payload exactly on the limit untouched", () => {
    const payload = { ...base, result: resultOfExactlyBytes(RUN_RESULT_INLINE_MAX_BYTES) };
    expect(truncateStartRunPayload(payload)).toBe(payload);
  });

  it("truncates one byte over the limit, keeping a usable head and the run id", () => {
    const result = resultOfExactlyBytes(RUN_RESULT_INLINE_MAX_BYTES + 1);
    const out = truncateStartRunPayload({ ...base, result });

    // The full copy is gone from the transcript, and unmistakably so.
    expect(out).not.toHaveProperty("result");
    expect(out.truncated).toBe(true);
    expect(out.result_size_bytes).toBe(RUN_RESULT_INLINE_MAX_BYTES + 1);
    // Run identity survives — it IS the pointer, so it must.
    expect(out).toMatchObject({ id: "run_1", packageId: "@acme/writer", status: "success" });

    // The head is genuinely usable: exactly one cap's worth of bytes, and a
    // real prefix of the serialization (so it starts inside the payload's own
    // structure rather than at some re-encoded boundary).
    const head = out.result_head as string;
    expect(new TextEncoder().encode(head).length).toBe(RUN_RESULT_INLINE_MAX_BYTES);
    expect(JSON.stringify(result).startsWith(head)).toBe(true);
    expect(head.startsWith('{"output":{"text":"xxx')).toBe(true);
    // And the model is told what it is holding + how to reach the rest.
    expect(String(out.message)).toContain("result_head");
    expect(String(out.message)).toContain("getRun");
    expect(String(out.message)).toContain("run_1");
  });

  it("truncates regardless of what the run published — the guard never opts out", () => {
    // The removed spill design skipped truncation when its copy was absent.
    // Nothing the run did (or failed to do) may disarm the cap now.
    const payload = { ...base, result: resultOfExactlyBytes(RUN_RESULT_INLINE_MAX_BYTES + 5_000) };
    expect(truncateStartRunPayload(payload).truncated).toBe(true);
  });

  it("still truncates when the payload carries no run id, minus the id in the text", () => {
    const { id: _id, ...noId } = base;
    const out = truncateStartRunPayload({
      ...noId,
      result: resultOfExactlyBytes(RUN_RESULT_INLINE_MAX_BYTES + 1),
    });
    expect(out.truncated).toBe(true);
    expect(String(out.message)).toContain("getRun");
  });

  it("leaves the sizes that produced the audited incident alone (9–11.6 KB)", () => {
    for (const size of [9_057, 11_583]) {
      const payload = { ...base, result: resultOfExactlyBytes(size) };
      expect(truncateStartRunPayload(payload)).toBe(payload);
    }
  });

  it("passes an unserializable result through rather than throwing", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const payload = { ...base, result: cyclic };
    expect(truncateStartRunPayload(payload)).toBe(payload);
  });

  it("cuts an oversized error at the same limit, whatever the result", () => {
    const error = "é".repeat(RUN_RESULT_INLINE_MAX_BYTES);
    const failed = { ...base, status: "failed", error };
    const head = "é".repeat(RUN_RESULT_INLINE_MAX_BYTES / 2);
    const cut = `${head}… (cut: ${RUN_RESULT_INLINE_MAX_BYTES * 2} bytes)`;
    expect(truncateStartRunPayload(failed)).toEqual({ ...failed, error: cut });

    const result = resultOfExactlyBytes(RUN_RESULT_INLINE_MAX_BYTES + 1);
    const both = truncateStartRunPayload({ ...failed, result });
    expect(both.error).toBe(cut);
    expect(both.truncated).toBe(true);

    const small = { ...failed, error: "boom" };
    expect(truncateStartRunPayload(small)).toBe(small);
  });

  it("leaves a resultless payload alone", () => {
    const payload = { ...base };
    expect(truncateStartRunPayload(payload)).toBe(payload);
  });
});

describe("start_run terminal step", () => {
  async function terminalPayload(files: StartRunFile[]): Promise<Record<string, unknown>> {
    const bigResult = resultOfExactlyBytes(RUN_RESULT_INLINE_MAX_BYTES * 2);
    const fetchImpl = (async (input: unknown) => {
      const url = String(input);
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      if (url.endsWith("/run")) return json({ id: "run_1", status: "pending" });
      if (url.includes("/api/files")) {
        // The list route reports each row's own container, with the two fields
        // `isFileProducedByRun` reads; `fetchRunFiles` keeps only the rows this
        // run produced.
        const data = files.map((doc) => ({
          ...doc,
          runId: "run_1",
          purpose: "agent_output",
        }));
        return json({ object: "list", data, hasMore: false });
      }
      return json({ id: "run_1", packageId: "@acme/writer", status: "success", result: bigResult });
    }) as unknown as typeof fetch;

    const payloads: Record<string, unknown>[] = [];
    for await (const step of startRunStepsWithFiles(
      { kind: "agent", scope: "@acme", name: "writer" },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl },
    )) {
      payloads.push(step.payload);
    }
    return payloads.at(-1)!;
  }

  it("serves the truncated payload alongside the run's own files", async () => {
    const terminal = await terminalPayload([reportFile]);
    expect(terminal.truncated).toBe(true);
    expect(terminal).not.toHaveProperty("result");
    // The agent's deliverable is still listed and is untouched by truncation.
    expect(terminal.files).toEqual([reportFile]);
  });

  it("truncates a run that published NOTHING — the case the old design missed", async () => {
    const terminal = await terminalPayload([]);
    expect(terminal.truncated).toBe(true);
    expect(terminal).not.toHaveProperty("result");
    expect(terminal).not.toHaveProperty("files");
  });
});
