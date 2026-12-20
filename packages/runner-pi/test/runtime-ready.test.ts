// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the `emitRuntimeReady` helper — the single-shot
 * `runtime_ready` step that `appstrate run` emits after the bundle is loaded
 * but before PiRunner's loop starts.
 */

import { describe, it, expect } from "bun:test";
import type { EventSink } from "@appstrate/afps-runtime/interfaces";
import type { RunEvent } from "@appstrate/afps-runtime/types";
import { readTranscriptEntryEvent } from "@appstrate/afps-runtime/events";
import { emitRuntimeReady } from "../src/runtime-ready.ts";

/** The step an event carries. */
function stepOf(event: RunEvent): unknown {
  const read = readTranscriptEntryEvent(event);
  return read?.ok ? read.entry : undefined;
}

function collectingSink(): { sink: EventSink; events: RunEvent[] } {
  const events: RunEvent[] = [];
  const sink: EventSink = {
    async handle(event) {
      events.push(event);
    },
    async finalize() {},
  };
  return { sink, events };
}

describe("emitRuntimeReady", () => {
  it("emits a single runtime_ready step", async () => {
    const { sink, events } = collectingSink();
    await emitRuntimeReady(
      sink,
      "run_abc",
      { extensions: 4, bootDurationMs: 1234 },
      () => 1_700_000_000_000,
    );

    expect(events).toHaveLength(1);
    const evt = events[0]!;
    expect(evt.type).toBe("appstrate.transcript.entry");
    expect(evt.runId).toBe("run_abc");
    expect(evt.timestamp).toBe(1_700_000_000_000);
    expect(stepOf(evt)).toEqual({
      kind: "step",
      type: "runtime_ready",
      level: "info",
      data: { extensions: 4, total_to_ready_ms: 1234 },
    });
  });

  it("merges caller-supplied phase timings into the step data", async () => {
    const { sink, events } = collectingSink();
    await emitRuntimeReady(
      sink,
      "run_phases",
      {
        extensions: 2,
        bootDurationMs: 500,
        phaseTimings: { provisioningMs: 120, sdkImportMs: 200 },
      },
      () => 1_700_000_000_000,
    );
    expect(stepOf(events[0]!)).toMatchObject({
      data: { extensions: 2, total_to_ready_ms: 500, provisioningMs: 120, sdkImportMs: 200 },
    });
  });

  it("rounds fractional boot durations to integer milliseconds", async () => {
    const { sink, events } = collectingSink();
    await emitRuntimeReady(sink, "run_y", { extensions: 0, bootDurationMs: 12.7 });
    expect(stepOf(events[0]!)).toMatchObject({ data: { total_to_ready_ms: 13 } });
  });

  it("propagates sink errors so the caller's bootstrap-error path can escalate", async () => {
    const failingSink: EventSink = {
      async handle() {
        throw new Error("HttpSink: retryable 500");
      },
      async finalize() {},
    };
    await expect(
      emitRuntimeReady(failingSink, "run_x", {
        extensions: 0,
        bootDurationMs: 0,
      }),
    ).rejects.toThrow(/retryable 500/);
  });
});
