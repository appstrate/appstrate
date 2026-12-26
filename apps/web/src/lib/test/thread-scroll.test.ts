// SPDX-License-Identifier: Apache-2.0

/** Where a thread stands as its content grows and its reader scrolls, in a card of 500px. */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { createThreadScroll, threadPartId } from "../thread-scroll.ts";

/** The heights of the parts, by run, in order. */
let heights: Record<string, number> = {};
let listeners = new Map<string, (event: object) => void>();
let resized = () => {};
let scrollTop = 0;
/** The entry the address names: how far in its part, and how tall. */
let entry: { part: string; at: number; height: number } | null = null;

const total = () => Object.values(heights).reduce((sum, height) => sum + height, 0);
const offsetOf = (id: string) => {
  const ids = Object.keys(heights);
  return ids.slice(0, ids.indexOf(id)).reduce((sum, above) => sum + heights[above]!, 0);
};

/** The buttons of a version switch, and the one that has the focus. */
let focused = "";
const button = (step: string) => ({
  enabled: true,
  getAttribute: () => step,
  focus: () => {
    focused = step;
  },
});
let steps = [button("previous"), button("next")];

const elementAt = (offset: () => number, height: () => number, isConnected: () => boolean) => ({
  get isConnected() {
    return isConnected();
  },
  getBoundingClientRect: () => ({ top: offset() - scrollTop, height: height() }),
  querySelectorAll: () => steps.filter(({ enabled }) => enabled),
});
const partOf = (id: string) =>
  id in heights
    ? elementAt(
        () => offsetOf(id),
        () => heights[id]!,
        () => id in heights,
      )
    : null;

const card = {
  clientHeight: 500,
  children: [],
  get scrollHeight() {
    return Math.max(500, total());
  },
  get scrollTop() {
    return scrollTop;
  },
  set scrollTop(top: number) {
    scrollTop = Math.max(0, Math.min(top, this.scrollHeight - 500));
  },
  contains: () => true,
  getBoundingClientRect: () => ({ top: 0, left: 0, width: 100 }),
  addEventListener: (name: string, listen: (event: object) => void) => listeners.set(name, listen),
  removeEventListener: (name: string) => listeners.delete(name),
};

const saved = ["document", "ResizeObserver", "CSS"].map(
  (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
);
beforeAll(() => {
  const installed = {
    document: {
      getElementById: (elementId: string) =>
        partOf(Object.keys(heights).find((id) => threadPartId(id) === elementId) ?? ""),
      querySelector: () => {
        const named = entry;
        return named
          ? elementAt(
              () => offsetOf(named.part) + named.at,
              () => named.height,
              () => true,
            )
          : null;
      },
      // What stands under the top of the card.
      elementFromPoint: () =>
        partOf(
          Object.keys(heights)
            .filter((id) => offsetOf(id) <= scrollTop + 1)
            .pop()!,
        ),
    },
    ResizeObserver: class {
      constructor(report: () => void) {
        resized = report;
      }
      observe() {}
      disconnect() {}
    },
    CSS: { escape: (text: string) => text },
  };
  for (const [name, value] of Object.entries(installed)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
});
afterAll(() => {
  for (const [name, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});
beforeEach(() => {
  listeners = new Map();
  scrollTop = 0;
  entry = null;
  focused = "";
  steps = [button("previous"), button("next")];
});

function attached(parts: Record<string, number>) {
  heights = parts;
  const scroll = createThreadScroll();
  scroll.attach(card as unknown as HTMLElement);
  return scroll;
}
const grow = (id: string, height: number) => {
  heights[id] = height;
  resized();
};
const scrollTo = (top: number) => {
  card.scrollTop = top;
  listeners.get("scroll")!({});
};
const press = (offset: number, expanded: "true" | "false") => {
  const fold = {
    ...elementAt(
      () => offset,
      () => 20,
      () => true,
    ),
    getAttribute: () => expanded,
  };
  listeners.get("click")!({ target: { closest: () => ({ ...fold, isConnected: true }) } });
};

describe("a thread opened at its end", () => {
  it("stays there until the reader leaves it, and again once they are back", () => {
    const scroll = attached({ a: 1000, b: 1000 });
    const told: boolean[] = [];
    scroll.subscribe(() => told.push(scroll.isFollowing()));
    scroll.open("b", null, true);
    expect(scrollTop).toBe(1500);
    grow("b", 1200);
    expect(scrollTop).toBe(1700);

    scrollTo(1000);
    grow("b", 1400);
    expect(scrollTop).toBe(1000);

    scrollTo(1900);
    grow("c", 300);
    expect(scrollTop).toBe(2200);
    expect(told).toEqual([false, true]);
  });

  it("does not move away from what the reader unfolds", () => {
    attached({ a: 1000, b: 1000 }).open("b", null, true);
    press(1800, "false");
    grow("b", 1800);
    expect(scrollTop).toBe(1500);
  });

  it("is followed again on demand, and left on demand", () => {
    const scroll = attached({ a: 1000, b: 1000 });
    scroll.open("b", null, true);
    scroll.follow(false);
    grow("b", 1300);
    expect(scrollTop).toBe(1500);
    scroll.follow(true);
    expect(scrollTop).toBe(1800);
  });
});

describe("a thread the browser pulls back, its content shorter for a moment", () => {
  /** `b` drawn twice, shorter then taller, before the scroll of the first is told. */
  const redraw = () => {
    heights.b = 100;
    card.scrollTop = scrollTop;
    heights.b = 1080;
    listeners.get("scroll")!({});
  };

  it("keeps the place it was given, at its end or on a part", () => {
    for (const [atEnd, place] of [
      [true, 1580],
      [false, 1000],
    ] as const) {
      const scroll = attached({ a: 1000, b: 1000 });
      scroll.open("b", null, atEnd);
      redraw();
      expect(scrollTop).toBe(place);
      expect(scroll.isFollowing()).toBe(atEnd);
    }
  });

  it("does not fight its reader, whose scroll measures what it reaches", () => {
    const scroll = attached({ a: 1000, b: 1000 });
    scroll.open("b", null, true);
    listeners.get("wheel")!({});
    heights.b = 1300;
    scrollTo(900);
    expect(scrollTop).toBe(900);
    expect(scroll.isFollowing()).toBe(false);
  });
});

describe("a thread opened on a run", () => {
  it("stands on its head while what is above loads, until the reader scrolls", () => {
    attached({ a: 1000, b: 1000, c: 1000 }).open("b", null, false);
    expect(scrollTop).toBe(1000);
    grow("a", 1400);
    expect(scrollTop).toBe(1400);
    // Past the head of `b`: it is what is read that holds, not where the thread was opened.
    scrollTo(1500);
    grow("a", 1600);
    expect(scrollTop).toBe(1700);
  });

  it("does not move for the same run opened again, nor for the thread's own run going on", () => {
    const scroll = attached({ a: 1000, b: 1000 });
    scroll.open("b", null, false);
    scrollTo(300);
    scroll.open("b", null, true);
    expect(scrollTop).toBe(300);
  });

  it("goes to the end for the next run, sent from where the reader stood", () => {
    const scroll = attached({ a: 1000, b: 1000 });
    scroll.open("b", null, false);
    scrollTo(300);
    heights.c = 400;
    scroll.open("c", null, true);
    expect(scrollTop).toBe(1900);
  });
});

describe("a thread opened on an entry", () => {
  it("centers it once it is drawn, and holds it, whatever the run does", () => {
    const scroll = attached({ a: 1000, b: 2000 });
    scroll.open("b", "7", true);
    expect(scrollTop).toBe(0);
    entry = { part: "b", at: 1000, height: 100 };
    resized();
    expect(scrollTop).toBe(1800);
    grow("a", 1200);
    expect(scrollTop).toBe(2000);
  });
});

describe("a version taking the place of another", () => {
  it("stands where the other was, its shorter part being read included", () => {
    const scroll = attached({ a: 1000, b: 700 });
    scroll.open("b", null, true);
    expect(scrollTop).toBe(1200);
    scroll.hold(threadPartId("b"), threadPartId("c"), "next");
    heights = { a: 1000, c: 100 };
    // The browser cannot stand past the end of a shorter thread.
    card.scrollTop = scrollTop;
    scroll.open("c", null, true);
    grow("c", 900);
    expect(scrollTop).toBe(1200);
    grow("a", 1100);
    expect(scrollTop).toBe(1300);
  });

  it("leaves the focus on the button pressed, or on the other at an end", () => {
    const scroll = attached({ a: 1000, b: 700, c: 700 });
    scroll.open("b", null, false);
    scroll.hold(threadPartId("b"), threadPartId("c"), "next");
    scroll.open("c", null, false);
    expect(focused).toBe("next");
    steps[1]!.enabled = false;
    scroll.hold(threadPartId("c"), threadPartId("b"), "next");
    scroll.open("b", null, false);
    expect(focused).toBe("previous");
  });
});
