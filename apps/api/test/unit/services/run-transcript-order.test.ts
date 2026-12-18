// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import type { RunEvent } from "@appstrate/afps-runtime/types";
import { transcriptEntryEvent, transcriptStep } from "@appstrate/afps-runtime/events";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { orderedRunSink } from "../../../src/services/run-launcher/transcript-order.ts";
import type { InProcessEventSink } from "../../../src/services/run-loop/in-process-sink.ts";
import type { TranscriptLiveHost } from "../../../src/services/transcript-live.ts";

const RUN = "run_order";

/** A sink recording what it stores, each store resolved when `release` says so. */
function recordingSink() {
  const stored: string[] = [];
  const pending: Array<() => void> = [];
  const sink: InProcessEventSink = {
    handle: (event: RunEvent) =>
      new Promise<void>((resolve) => {
        pending.push(() => {
          stored.push(label(event));
          resolve();
        });
      }),
    finalize: async () => {
      stored.push("finalize");
    },
    emit: () => {},
    drain: async () => {},
  };
  const drain = async () => {
    while (pending.length > 0) pending.shift()!();
    await Bun.sleep(0);
  };
  return { sink, stored, pending, drain };
}

function label(event: RunEvent): string {
  const entry = event.entry as TranscriptEntryBody;
  if (entry.kind === "step") return `step:${String(entry.data.message)}`;
  return `${entry.role}:${entry.parts[0]?.type === "text" ? entry.parts[0].content : ""}`;
}

const step = (message: string) =>
  transcriptEntryEvent(RUN, transcriptStep("log", "info", { message }));
const message = (role: "system" | "user" | "assistant", content: string) =>
  transcriptEntryEvent(RUN, { kind: "message", role, parts: [{ type: "text", content }] });

describe("orderedRunSink", () => {
  it("stores the launch's steps and the early ones right after the launching message", async () => {
    const { sink, stored, drain } = recordingSink();
    const ordered = orderedRunSink(sink, RUN, {
      launchSteps: [transcriptStep("log", "info", { message: "launch" })],
    });

    await ordered.handle(step("early"));
    const system = ordered.handle(message("system", "instructions"));
    await drain();
    await system;
    const user = ordered.handle(message("user", "go"));
    await drain();
    await user;
    await drain();
    void ordered.handle(step("later"));
    await drain();

    expect(stored).toEqual([
      "system:instructions",
      "user:go",
      "step:launch",
      "step:early",
      "step:later",
    ]);
  });

  it("stores the held steps at finalize when no message ever launched the run", async () => {
    const { sink, stored, drain } = recordingSink();
    const ordered = orderedRunSink(sink, RUN, {
      launchSteps: [transcriptStep("log", "info", { message: "launch" })],
    });
    await ordered.handle(step("early"));

    const done = ordered.finalize({ status: "failed", output: null });
    await drain();
    await done;
    expect(stored).toEqual(["step:launch", "step:early", "finalize"]);
    // Nothing is held any more: a second flush stores nothing twice.
    await ordered.flushHeld();
    expect(stored).toHaveLength(3);
  });

  it("announces an assistant message settled only once its entry is stored", async () => {
    const { sink, drain } = recordingSink();
    const calls: string[] = [];
    const live: TranscriptLiveHost = {
      delta: () => {},
      endMessage: () => {
        calls.push("end");
        return "msg_1";
      },
      settled: (key) => calls.push(`settled:${key}`),
      close: async () => {},
    };
    const ordered = orderedRunSink(sink, RUN, { live });
    const user = ordered.handle(message("user", "go"));
    await drain();
    await user;

    const stored = ordered.handle(message("assistant", "done"));
    expect(calls).toEqual(["end"]);
    await drain();
    await stored;
    await Bun.sleep(0);
    expect(calls).toEqual(["end", "settled:msg_1"]);
  });

  it("settles a streamed message whose entry the store refused", async () => {
    const calls: string[] = [];
    const live: TranscriptLiveHost = {
      delta: () => {},
      endMessage: () => "msg_2",
      settled: (key) => calls.push(`settled:${key}`),
      close: async () => {},
    };
    const failing: InProcessEventSink = {
      handle: () => Promise.reject(new Error("store down")),
      finalize: async () => {},
      emit: () => {},
      drain: async () => {},
    };
    const ordered = orderedRunSink(failing, RUN, { live });

    await expect(ordered.handle(message("assistant", "lost"))).rejects.toThrow("store down");
    await Bun.sleep(0);

    expect(calls).toEqual(["settled:msg_2"]);
  });

  it("stores a streamed assistant message with the key its pieces streamed under, without touching the event", async () => {
    const events: RunEvent[] = [];
    const sink: InProcessEventSink = {
      handle: async (event) => {
        events.push(event);
      },
      finalize: async () => {},
      emit: () => {},
      drain: async () => {},
    };
    const live: TranscriptLiveHost = {
      delta: () => {},
      endMessage: () => "msg_3",
      settled: () => {},
      close: async () => {},
    };
    const ordered = orderedRunSink(sink, RUN, { live });
    const assistant = message("assistant", "done");

    await ordered.handle(assistant);

    expect(events[0]!.entry).toMatchObject({ role: "assistant", message: "msg_3" });
    expect(assistant.entry).not.toHaveProperty("message");
  });

  it("stores an assistant message with no key when nothing of it streamed", async () => {
    const events: RunEvent[] = [];
    const sink: InProcessEventSink = {
      handle: async (event) => {
        events.push(event);
      },
      finalize: async () => {},
      emit: () => {},
      drain: async () => {},
    };
    const live: TranscriptLiveHost = {
      delta: () => {},
      endMessage: () => undefined,
      settled: () => {},
      close: async () => {},
    };
    const ordered = orderedRunSink(sink, RUN, { live });

    await ordered.handle(message("assistant", "done"));

    expect(events[0]!.entry).not.toHaveProperty("message");
  });
});
