// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import type { EventSink } from "@appstrate/afps-runtime/interfaces";
import type { RunEvent } from "@appstrate/afps-runtime/types";
import { transcriptEntryEvent, transcriptStep } from "@appstrate/afps-runtime/events";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { launchOrderedSink } from "../src/commands/run/transcript-order.ts";

const message = (role: "system" | "user" | "assistant"): TranscriptEntryBody => ({
  kind: "message",
  role,
  parts: [{ type: "text", content: role }],
});
const label = (event: RunEvent): string => {
  const entry = event.entry as TranscriptEntryBody;
  return entry.kind === "step" ? `step:${entry.type}` : entry.role;
};

function capture() {
  const handled: RunEvent[] = [];
  const inner = {
    handle: async (event: RunEvent) => {
      handled.push(event);
    },
    finalize: async () => {
      handled.push({ type: "finalized", timestamp: 0, runId: "r" });
    },
  } as unknown as EventSink;
  return { handled, sink: launchOrderedSink(inner as never) };
}

describe("launchOrderedSink", () => {
  it("stores the steps recorded before the launch after the system and user messages", async () => {
    const { handled, sink } = capture();
    await sink.handle(
      transcriptEntryEvent("r", transcriptStep("warning", "warn", { message: "w" })),
    );
    await sink.handle(transcriptEntryEvent("r", transcriptStep("runtime_ready", "info", {})));
    await sink.handle(transcriptEntryEvent("r", message("system")));
    await sink.handle(transcriptEntryEvent("r", message("user")));
    await sink.handle(transcriptEntryEvent("r", transcriptStep("output", "info", {})));
    await sink.handle(transcriptEntryEvent("r", message("assistant")));

    expect(handled.map(label)).toEqual([
      "system",
      "user",
      "step:warning",
      "step:runtime_ready",
      "step:output",
      "assistant",
    ]);
  });

  it("lets other events through at once, and flushes held steps at finalize", async () => {
    const { handled, sink } = capture();
    await sink.handle({ type: "appstrate.metric", timestamp: 0, runId: "r" });
    await sink.handle(
      transcriptEntryEvent("r", transcriptStep("warning", "warn", { message: "w" })),
    );
    expect(handled.map((e) => e.type)).toEqual(["appstrate.metric"]);
    await sink.finalize({ status: "failed", output: null } as never);
    expect(handled.map((e) => e.type)).toEqual([
      "appstrate.metric",
      "appstrate.transcript.entry",
      "finalized",
    ]);
  });

  it("hands the held steps over on flush, for a run closed before its user message", async () => {
    const { handled, sink } = capture();
    await sink.handle(
      transcriptEntryEvent("r", transcriptStep("warning", "warn", { message: "w" })),
    );
    await sink.handle(transcriptEntryEvent("r", transcriptStep("runtime_ready", "info", {})));
    expect(handled).toHaveLength(0);
    await sink.flush();
    expect(handled.map(label)).toEqual(["step:warning", "step:runtime_ready"]);
    await sink.flush();
    expect(handled).toHaveLength(2);
  });

  it("lets nothing overtake the held steps while they are handed over", async () => {
    const handled: string[] = [];
    // Each event the inner sink takes stays in flight until the test lets it end.
    const inFlight: Array<() => void> = [];
    const inner = {
      handle: (event: RunEvent) => {
        handled.push(label(event));
        return new Promise<void>((resolve) => inFlight.push(resolve));
      },
      finalize: async () => {},
    } as unknown as EventSink;
    const sink = launchOrderedSink(inner);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const release = async () => {
      while (inFlight.length > 0) {
        inFlight.shift()!();
        await settle();
      }
    };

    void sink.handle(
      transcriptEntryEvent("r", transcriptStep("warning", "warn", { message: "w" })),
    );
    void sink.handle(transcriptEntryEvent("r", transcriptStep("runtime_ready", "info", {})));
    const user = sink.handle(transcriptEntryEvent("r", message("user")));
    await settle();
    // The user message ends: the first held step is in flight, the second still waits.
    inFlight.shift()!();
    await settle();
    expect(handled).toEqual(["user", "step:warning"]);
    const later = [
      sink.handle(transcriptEntryEvent("r", transcriptStep("output", "info", {}))),
      sink.handle(transcriptEntryEvent("r", message("assistant"))),
    ];
    await settle();
    await release();
    await Promise.all([user, ...later]);

    expect(handled).toEqual([
      "user",
      "step:warning",
      "step:runtime_ready",
      "step:output",
      "assistant",
    ]);
  });
});
