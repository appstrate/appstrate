// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  createMessageQueue,
  draftInQueue,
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

describe("createMessageQueue", () => {
  it("queues trimmed texts and removes by index", () => {
    const q = createMessageQueue();
    q.add("  hello ");
    q.add("world");
    expect(q.getSnapshot().items).toEqual([{ text: "hello" }, { text: "world" }]);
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

  it("holds its items until they are released, or taken", () => {
    const q = createMessageQueue();
    q.add("a");
    q.hold();
    expect(q.getSnapshot()).toEqual({ items: [{ text: "a" }], held: true });
    q.release();
    expect(q.getSnapshot()).toEqual({ items: [{ text: "a" }], held: false });
    q.hold();
    expect(q.take()).toEqual({ text: "a" });
    expect(q.getSnapshot()).toEqual({ items: [], held: false });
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
    const files = [{ id: "1", source: new File([], "contrat.pdf"), in: {} }];
    expect(waitsForReply({ text: "lis", files })).toBe(true);
    expect(waitsForReply({ text: AGENT, files: [] })).toBe(true);
  });

  it("lets a text queue, one that names a skill too: it is pinned when the queue is sent", () => {
    expect(waitsForReply({ text: "more", files: [] })).toBe(false);
    expect(waitsForReply({ text: "use :skill[tone]{name=@acme/tone}", files: [] })).toBe(false);
  });
});
