// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import type { RunEvent } from "@appstrate/afps-runtime/types";
import { transcriptEntryEvent, transcriptStep } from "@appstrate/afps-runtime/events";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { orderedRunSink } from "../../../src/services/run-launcher/transcript-order.ts";
import type { InProcessEventSink } from "../../../src/services/run-loop/in-process-sink.ts";
import {
  openTranscriptLive,
  subscribeTranscriptLive,
} from "../../../src/services/transcript-live.ts";
import { waitUntil } from "../../helpers/run-connection-fixtures.ts";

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
      live: await openTranscriptLive({ runId: RUN }, RUN),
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
      live: await openTranscriptLive({ runId: RUN }, RUN),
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

  it("hands an assistant message over at the call: the next piece is another message's", async () => {
    const owner = { runId: `run_${crypto.randomUUID()}` };
    const frames: string[] = [];
    const stop = await subscribeTranscriptLive(owner, ({ event, data }) => {
      frames.push(`${event} ${data.message}`);
    });
    const live = await openTranscriptLive(owner, owner.runId);
    const receipt = { entryId: "7" };
    const store = Promise.withResolvers<typeof receipt>();
    const handed: RunEvent[] = [];
    const sink: InProcessEventSink = {
      ...recordingSink().sink,
      handle: (event) => {
        handed.push(event);
        return store.promise;
      },
    };
    const assistant = message("assistant", "one");

    live.delta({ type: "text", index: 0, delta: "one" });
    const answer = orderedRunSink(sink, RUN, { live }).handle(assistant);
    // The loop goes on writing without waiting for the store.
    live.delta({ type: "text", index: 0, delta: "two" });
    store.resolve(receipt);
    expect(await answer).toEqual(receipt);
    await waitUntil("the second message", () => frames.length === 3);

    const { message: key } = handed[0]!.entry as { message: string };
    expect(frames.slice(0, 2)).toEqual([`delta ${key}`, `settled ${key}`]);
    expect(frames[2]).toMatch(/^partial /);
    expect(frames[2]).not.toContain(key);
    expect(assistant.entry).not.toHaveProperty("message");
    await live.close();
    await stop();
  });
});
