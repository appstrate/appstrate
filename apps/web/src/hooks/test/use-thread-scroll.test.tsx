// SPDX-License-Identifier: Apache-2.0

/** Where a thread stands as its content grows and its reader scrolls, on a page of 500px. */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { threadMessageId, useThreadScroll } from "../use-thread-scroll.ts";

const container = installPlainDocument();

/** The heights of the messages, by id, in order. */
let heights: Record<string, number> = {};
let listeners = new Map<string, (event: object) => void>();
let resized = () => {};
let scrollTop = 0;

const total = () => Object.values(heights).reduce((sum, height) => sum + height, 0);
const page = {
  clientHeight: 500,
  get scrollHeight() {
    return Math.max(500, total());
  },
  get scrollTop() {
    return scrollTop;
  },
  set scrollTop(top: number) {
    scrollTop = Math.max(0, Math.min(top, this.scrollHeight - 500));
  },
  addEventListener: (name: string, listen: (event: object) => void) => listeners.set(name, listen),
  removeEventListener: (name: string) => listeners.delete(name),
};
const thread = { closest: () => page, getBoundingClientRect: () => ({ top: -scrollTop }) };
const threadRef = { current: thread as unknown as HTMLElement };

function elementOf(elementId: string) {
  const ids = Object.keys(heights);
  const at = ids.findIndex((id) => threadMessageId(id) === elementId);
  if (at < 0) return null;
  const above = ids.slice(0, at).reduce((sum, id) => sum + heights[id]!, 0);
  return {
    getBoundingClientRect: () => ({ top: above - scrollTop }),
    querySelectorAll: () => STEPS.filter(({ enabled }) => enabled),
  };
}

/** The buttons of a message's version switch, and the one that has the focus. */
let focused = "";
const button = (step: string) => ({
  enabled: true,
  getAttribute: () => step,
  focus: () => {
    focused = step;
  },
});
const STEPS = [button("previous"), button("next")];

const realObserver = globalThis.ResizeObserver;
beforeAll(() => {
  Object.assign(document, { getElementById: elementOf });
  globalThis.ResizeObserver = class {
    constructor(report: () => void) {
      resized = report;
    }
    observe() {}
    disconnect() {}
  } as never;
});
afterAll(() => {
  globalThis.ResizeObserver = realObserver;
});
let leave = () => {};
afterEach(() => leave());

/** Opens the thread on `named`; returns what its messages call, and a change of address. */
async function open(named: string | null, messages: Record<string, number>) {
  heights = messages;
  listeners = new Map();
  scrollTop = 0;
  let hold: ReturnType<typeof useThreadScroll> = () => {};
  function Thread({ messageId }: { messageId: string | null }) {
    hold = useThreadScroll(threadRef, messageId);
    return null;
  }
  const root = createRoot(container());
  const go = (messageId: string | null) => act(() => root.render(<Thread messageId={messageId} />));
  await go(named);
  leave = () => act(() => root.unmount());
  return { hold: (from: string, to: string) => hold(from, to, "next"), go };
}
const grow = (id: string, height: number) => {
  heights[id] = height;
  resized();
};
const scrollTo = (top: number) => {
  page.scrollTop = top;
  listeners.get("scroll")!({});
};

describe("a thread opened on no message", () => {
  it("stays at its end until the reader leaves it, and again once they are back", async () => {
    await open(null, { a: 1000, b: 1000 });
    expect(scrollTop).toBe(1500);
    grow("b", 1200);
    expect(scrollTop).toBe(1700);

    scrollTo(1000);
    grow("b", 1400);
    expect(scrollTop).toBe(1000);

    scrollTo(1900);
    grow("c", 300);
    expect(scrollTop).toBe(2200);
  });

  it("is not left by the browser holding the reader's place while content grows", async () => {
    await open(null, { a: 1000, b: 1000 });
    heights = { a: 1300, b: 1300 };
    scrollTo(1800);
    resized();
    expect(scrollTop).toBe(2100);
  });

  it("does not move away from what the reader unfolds", async () => {
    await open(null, { a: 1000, b: 1000 });
    listeners.get("click")!({ target: { closest: () => ({}) } });
    grow("b", 1800);
    expect(scrollTop).toBe(1500);
  });
});

describe("a thread opened on a message", () => {
  it("stands on it while what is around loads, until the reader scrolls", async () => {
    await open("b", { a: 1000, b: 1000, c: 1000 });
    expect(scrollTop).toBe(1000);
    grow("a", 1400);
    expect(scrollTop).toBe(1400);
    listeners.get("wheel")!({});
    grow("a", 1600);
    expect(scrollTop).toBe(1400);
  });

  it("stands at its end when the message is not in it", async () => {
    await open("x", { a: 1000, b: 1000 });
    expect(scrollTop).toBe(1500);
  });
});

describe("a message taking the place of another", () => {
  it("stands where the other was, from the end too", async () => {
    const { hold, go } = await open(null, { a: 1000, b: 700 });
    expect(scrollTop).toBe(1200);
    hold("b", "c");
    heights = { a: 1000, c: 100 };
    // The browser cannot stand past the end of a shorter thread.
    page.scrollTop = scrollTop;
    await go("c");
    grow("c", 900);
    expect(scrollTop).toBe(1200);
    grow("a", 1100);
    expect(scrollTop).toBe(1300);
  });

  it("leaves the focus on the button pressed, or on the other at an end", async () => {
    const { hold, go } = await open("b", { a: 1000, b: 700, c: 700 });
    hold("b", "c");
    await go("c");
    expect(focused).toBe("next");
    STEPS[1]!.enabled = false;
    hold("c", "b");
    await go("b");
    expect(focused).toBe("previous");
  });
});
