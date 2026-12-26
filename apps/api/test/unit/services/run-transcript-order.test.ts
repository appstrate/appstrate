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

/**
 * The live channel of a run, the key of the first message it announces settled, and every frame
 * it publishes, as « event message ».
 */
async function openLive(onSettled: () => void = () => {}) {
  const owner = { runId: `run_${crypto.randomUUID()}` };
  const first = Promise.withResolvers<string>();
  const frames: string[] = [];
  const stop = await subscribeTranscriptLive(owner, ({ event, data }) => {
    frames.push(`${event} ${data.message}`);
    if (event !== "settled") return;
    onSettled();
    first.resolve(data.message);
  });
  const live = await openTranscriptLive(owner, owner.runId);
  const close = async () => {
    await live.close();
    await stop();
  };
  return { live, settled: first.promise, frames, close };
}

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
    const { sink, stored, drain } = recordingSink();
    const { live, settled, close } = await openLive(() => stored.push("settled"));
    const ordered = orderedRunSink(sink, RUN, { live });
    const user = ordered.handle(message("user", "go"));
    await drain();
    await user;

    const answer = ordered.handle(message("assistant", "done"));
    await Bun.sleep(0);
    expect(stored).toEqual(["user:go"]);
    await drain();
    await answer;
    await settled;
    expect(stored).toEqual(["user:go", "assistant:done", "settled"]);
    await close();
  });

  it("hands an assistant message over at the call: the next piece is another message's", async () => {
    const { sink, drain } = recordingSink();
    const { live, settled, frames, close } = await openLive();
    const ordered = orderedRunSink(sink, RUN, { live });

    live.delta({ type: "text", index: 0, delta: "one" });
    const answer = ordered.handle(message("assistant", "one"));
    // The loop goes on writing without waiting for the store.
    live.delta({ type: "text", index: 0, delta: "two" });
    await Bun.sleep(0);
    await drain();
    await answer;
    const first = await settled;
    await waitUntil("the second message", () => frames.length === 3);

    expect(frames.slice(0, 2)).toEqual([`delta ${first}`, `settled ${first}`]);
    expect(frames[2]).toMatch(/^partial /);
    expect(frames[2]).not.toContain(first);
    await close();
  });

  it("settles a streamed message whose entry the store refused", async () => {
    let refused: RunEvent | undefined;
    const failing: InProcessEventSink = {
      handle: (event) => {
        refused = event;
        return Promise.reject(new Error("store down"));
      },
      finalize: async () => {},
      emit: () => {},
      drain: async () => {},
    };
    const { live, settled, close } = await openLive();
    const ordered = orderedRunSink(failing, RUN, { live });

    await expect(ordered.handle(message("assistant", "lost"))).rejects.toThrow("store down");

    expect(refused!.entry).toMatchObject({ message: await settled });
    await close();
  });

  describe("an assistant message", () => {
    const receipt = { entryId: "7" };
    /** A sink answering a receipt, and the events it was handed. */
    function receivingSink() {
      const events: RunEvent[] = [];
      const sink: InProcessEventSink = {
        handle: async (event) => {
          events.push(event);
          return receipt;
        },
        finalize: async () => {},
        emit: () => {},
        drain: async () => {},
      };
      return { sink, events };
    }

    it("is stored with the key its pieces streamed under, without touching the event", async () => {
      const { sink, events } = receivingSink();
      const { live, settled, close } = await openLive();
      const ordered = orderedRunSink(sink, RUN, { live });
      const assistant = message("assistant", "done");

      expect(await ordered.handle(assistant)).toEqual(receipt);

      expect(events[0]!.entry).toMatchObject({ role: "assistant", message: await settled });
      expect(assistant.entry).not.toHaveProperty("message");
      await close();
    });

    it("is stored as it stands by a run with no live channel", async () => {
      const { sink, events } = receivingSink();
      const assistant = message("assistant", "done");

      expect(await orderedRunSink(sink, RUN).handle(assistant)).toEqual(receipt);

      expect(events).toEqual([assistant]);
    });
  });
});
