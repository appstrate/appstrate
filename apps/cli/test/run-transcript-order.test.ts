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
});
