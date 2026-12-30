// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  createMessageQueue,
  draftInQueue,
  flushDecision,
  joinQueued,
  queuedAgain,
  waitsForReply,
} from "../src/ui/message-queue.ts";

const AGENT = ":agent[Report]{name=run-report} for Q3";
const text = (content: string) => ({ type: "text" as const, text: content });
const FILE = {
  id: "att_1",
  type: "document" as const,
  name: "contrat.pdf",
  status: { type: "complete" as const },
  content: [],
};

describe("joinQueued", () => {
  it("joins queued texts into one message, a blank line apart", () => {
    expect(joinQueued(["a", "b", "c"])).toBe("a\n\nb\n\nc");
  });
});

describe("flushDecision", () => {
  const queued = { items: [{ text: "a" }], stopped: false };

  it("sends when the turn ends with a queue", () => {
    expect(flushDecision({ wasRunning: true, running: false, snapshot: queued })).toBe("send");
  });

  it("holds when the user stopped the turn", () => {
    expect(
      flushDecision({
        wasRunning: true,
        running: false,
        snapshot: { ...queued, stopped: true },
      }),
    ).toBe("hold");
  });

  it("does nothing while running, when idle, or with an empty queue", () => {
    expect(flushDecision({ wasRunning: true, running: true, snapshot: queued })).toBe("none");
    expect(flushDecision({ wasRunning: false, running: false, snapshot: queued })).toBe("none");
    expect(
      flushDecision({
        wasRunning: true,
        running: false,
        snapshot: { items: [], stopped: true },
      }),
    ).toBe("none");
  });
});

describe("createMessageQueue", () => {
  it("queues trimmed texts, ignores blanks and removes by index", () => {
    const q = createMessageQueue();
    expect(q.add("  hello ")).toBe(true);
    expect(q.add("   ")).toBe(false);
    q.add("world");
    q.remove(0);
    expect(q.getSnapshot().items).toEqual([{ text: "world" }]);
  });

  it("notifies subscribers and gives a new snapshot per change", () => {
    const q = createMessageQueue();
    let calls = 0;
    const off = q.subscribe(() => calls++);
    const before = q.getSnapshot();
    q.add("a");
    expect(calls).toBe(1);
    expect(q.getSnapshot()).not.toBe(before);
    off();
    q.add("b");
    expect(calls).toBe(1);
  });

  it("take empties the queue and forgets a Stop; releaseStop keeps the items", () => {
    const q = createMessageQueue();
    q.add("a");
    q.markStopped();
    q.releaseStop();
    expect(q.getSnapshot()).toEqual({ items: [{ text: "a" }], stopped: false });
    q.markStopped();
    expect(q.take()).toEqual({ text: "a" });
    expect(q.getSnapshot()).toEqual({ items: [], stopped: false });
    expect(q.take()).toBeUndefined();
  });

  it("takes the texts up to the next message that leaves alone, put back first", () => {
    const q = createMessageQueue();
    const withFile = queuedAgain({
      content: [text("lis")],
      attachments: [FILE],
      metadata: { custom: {} },
    });
    for (const item of ["b", "c"]) q.add(item);
    q.putBack({ text: AGENT });
    q.putBack({ text: "a" });
    q.putBack(withFile);
    expect(q.take()).toEqual(withFile);
    expect(q.take()).toEqual({ text: "a" });
    expect(q.take()).toEqual({ text: AGENT });
    expect(q.take()).toEqual({ text: "b\n\nc" });
  });
});

describe("queuedAgain", () => {
  it("keeps a plain send as its text, to join the others", () => {
    expect(
      queuedAgain({ content: [text("a")], attachments: [], metadata: { custom: {} } }),
    ).toEqual({ text: "a" });
  });

  it("keeps the whole of a send with files", () => {
    const send = { content: [text("lis")], attachments: [FILE], metadata: { custom: {} } };
    expect(queuedAgain(send)).toMatchObject({ text: "lis", append: send });
  });
});

describe("draftInQueue", () => {
  it("joins the draft to the texts it would leave with, not to a message leaving alone", () => {
    expect(draftInQueue([{ text: "a" }, { text: "b" }], "c")).toBe("a\n\nb\n\nc");
    expect(draftInQueue([{ text: "a" }, { text: AGENT }, { text: "b" }], "c")).toBe("b\n\nc");
    expect(draftInQueue([{ text: AGENT }], "c")).toBe("c");
  });
});

describe("waitsForReply", () => {
  it("keeps a draft with a file, or that names an agent, until the turn ends", () => {
    expect(waitsForReply({ text: "lis", hasFiles: true })).toBe(true);
    expect(waitsForReply({ text: AGENT, hasFiles: false })).toBe(true);
  });

  it("lets a text queue, one that names a skill too: it is pinned when the queue is sent", () => {
    expect(waitsForReply({ text: "more", hasFiles: false })).toBe(false);
    expect(waitsForReply({ text: "use :skill[tone]{name=@acme/tone}", hasFiles: false })).toBe(
      false,
    );
  });
});
