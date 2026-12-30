// SPDX-License-Identifier: Apache-2.0

/** Where a thread stands as its content grows and its reader scrolls, in a card of 500px. */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import {
  createThreadScroll,
  threadPartId,
  threadQuestionId,
  threadVersionsId,
} from "../thread-scroll.ts";

/** The heights of the parts, by run, in order. */
let heights: Record<string, number> = {};
let listeners = new Map<string, (event: object) => void>();
let resized = () => {};
let redrawn = () => {};
let scrollTop = 0;
/** How far down the screen the thread starts: the header above it. */
let header = 0;
/** The lines drawn, by their entry: how far in their part, and how tall. */
let entries: Record<string, { part: string; at: number; height: number }> = {};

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
  getBoundingClientRect: () => ({ top: header + offset() - scrollTop, height: height() }),
  querySelectorAll: () => steps.filter(({ enabled }) => enabled),
  parentElement: null as object | null,
});
const drawnPart = (id: string) => {
  const at = elementAt(
    () => offsetOf(id),
    () => heights[id]!,
    () => id in heights,
  );
  return Object.assign(at, {
    id,
    focus: ({ preventScroll }: FocusOptions) => {
      focused = preventScroll ? id : `scrolled to ${id}`;
    },
  });
};
/** One element per part, line or card drawn. */
let drawnParts = new Map<string, ReturnType<typeof drawnPart>>();
const partOf = (id: string) => {
  if (!(id in heights)) return null;
  if (!drawnParts.has(id)) drawnParts.set(id, drawnPart(id));
  return drawnParts.get(id)!;
};
/** What stands under the top of the card, when it is not a part. */
let under: object | null = null;

const drawnLine = (id: string, line: (typeof entries)[string]) => ({
  ...elementAt(
    () => offsetOf(line.part) + line.at,
    () => line.height,
    () => entries[id] === line,
  ),
  focus: () => {
    focused = `line ${id}`;
  },
});
/** One element per line drawn. */
const drawnLines = new WeakMap<object, ReturnType<typeof drawnLine>>();
const entryOf = (id: string) => {
  const line = entries[id];
  if (!line) return null;
  if (!drawnLines.has(line)) drawnLines.set(line, drawnLine(id, line));
  return drawnLines.get(line)!;
};

/** What holds the parts, as tall as they are unless room is made under them. */
const column = {
  ...elementAt(
    () => 0,
    () => total(),
    () => true,
  ),
  style: { marginBottom: "" },
  get children() {
    return Object.keys(heights).map((id) => partOf(id)!);
  },
  get firstElementChild(): object | null {
    return this.children[0] ?? null;
  },
};
const card = {
  clientHeight: 500,
  clientWidth: 600,
  firstElementChild: column,
  // The first part, or `[data-item-id="7"]`, whichever line is marked as the open one.
  querySelector: (selector: string) =>
    selector.startsWith("[id^=")
      ? partOf(Object.keys(heights).find((id) => /^\w/.test(id)) ?? "")
      : entryOf(selector.match(/"(.*)"/)![1]!),
  children: [],
  get scrollHeight() {
    return Math.max(500, total() + (Number.parseFloat(column.style.marginBottom) || 0));
  },
  get scrollTop() {
    return scrollTop;
  },
  set scrollTop(top: number) {
    scrollTop = Math.max(0, Math.min(top, this.scrollHeight - 500));
  },
  contains: () => true,
  getBoundingClientRect: () => ({ top: header, left: 0, width: 100 }),
  addEventListener: (name: string, listen: (event: object) => void) => listeners.set(name, listen),
  removeEventListener: (name: string) => listeners.delete(name),
};

const saved = ["document", "ResizeObserver", "MutationObserver", "CSS"].map(
  (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
);
beforeAll(() => {
  const installed = {
    document: {
      body: "body",
      get activeElement() {
        const lends = { link: "a,", tab: "[role=tab]", back: "[data-panel-back]" }[focused];
        return focused
          ? { matches: (selector: string) => !!lends && selector.includes(lends) }
          : "body";
      },
      // The card of the question of `b` (`?b`) is a part of its own here; a switch, its part.
      getElementById: (elementId: string) =>
        partOf(
          Object.keys(heights).find((id) =>
            [
              threadPartId(id),
              threadVersionsId(id),
              id.replace(/^\?(.*)/, (_, run) => threadQuestionId(run)),
            ].includes(elementId),
          ) ?? "",
        ),
      elementFromPoint: () =>
        under ??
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
    MutationObserver: class {
      constructor(report: () => void) {
        redrawn = report;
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
  header = 0;
  entries = {};
  focused = "";
  drawnParts = new Map();
  under = null;
  steps = [button("previous"), button("next")];
  column.style.marginBottom = "";
  card.clientWidth = 600;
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
  listeners.get("scroll")!({ target: card });
};
/** A press on a fold, or on a line that is none (`expanded: null`). */
const press = (el: ReturnType<typeof elementAt>, expanded: "true" | "false" | null) => {
  const pressed = Object.assign(el, { getAttribute: () => expanded });
  const closest = (selector: string) =>
    expanded !== null || selector.includes("[data-item-id]") ? pressed : null;
  listeners.get("click")!({ target: { closest } });
};
const foldAt = (offset: number) =>
  elementAt(
    () => offset,
    () => 20,
    () => true,
  );

describe("a header that grows over the thread", () => {
  const headerTakes = (height: number) => {
    header = height;
    resized();
  };

  it("leaves what is read where it is on screen, and gives it back its place", () => {
    const scroll = attached({ a: 1000, b: 1000 });
    scroll.open("b", null, "end");
    scrollTo(700);
    headerTakes(12);
    expect(scrollTop).toBe(712);
    headerTakes(0);
    expect(scrollTop).toBe(700);
  });

  it("keeps a run it opened on at the head, under it", () => {
    const scroll = attached({ a: 1000, b: 1000 });
    scroll.open("b", null, "head");
    headerTakes(12);
    expect(scrollTop).toBe(1000);
  });
});

describe("a thread opened at its end", () => {
  it("stays there until the reader leaves it, and again once they are back", () => {
    const scroll = attached({ a: 1000, b: 1000 });
    const told: boolean[] = [];
    scroll.subscribe(() => told.push(scroll.isFollowing()));
    scroll.open("b", null, "end");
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

  it.each([1, 2, 5, 39])("is left %d px at a time, and followed again on the way back", (by) => {
    const scroll = attached({ a: 1000, b: 1000 });
    scroll.open("b", null, "end");
    for (let step = 1; step <= 5; step++) {
      scrollTo(1500 - step * by);
      grow("b", heights.b! + 30);
      expect(scrollTop).toBe(1500 - step * by);
    }
    expect(scroll.isFollowing()).toBe(false);
    scrollTo(1630);
    grow("b", 1300);
    expect(scrollTop).toBe(1800);
  });

  it("is followed again by who comes down to it as more is written", () => {
    const scroll = attached({ a: 1000, b: 1000 });
    scroll.open("b", null, "end");
    scrollTo(1000);
    // The end they saw, told once the lines after it are drawn.
    card.scrollTop = 1500;
    grow("b", 1100);
    expect(scrollTop).toBe(1600);
    expect(scroll.isFollowing()).toBe(true);
  });

  it("is followed again by who glides down to where it was, not by who comes there later", async () => {
    for (const later of [false, true]) {
      const scroll = attached({ a: 1000, b: 1000 });
      scroll.open("b", null, "end");
      scrollTo(1000);
      listeners.get("keydown")!({});
      // Drawn before the first move.
      if (!later) grow("b", 1050);
      scrollTo(1200);
      if (later) await Bun.sleep(200);
      grow("b", 1100);
      grow("b", 1200);
      scrollTo(1500);
      expect(scroll.isFollowing()).toBe(!later);
    }
  });

  it("does not move away from what the reader unfolds", () => {
    attached({ a: 1000, b: 1000 }).open("b", null, "end");
    press(foldAt(1800), "false");
    grow("b", 1800);
    expect(scrollTop).toBe(1500);
  });

  it("is followed again on demand, and left on demand", () => {
    const scroll = attached({ a: 1000, b: 1000 });
    scroll.open("b", null, "end");
    scroll.follow(false);
    grow("b", 1300);
    expect(scrollTop).toBe(1500);
    scroll.follow(true);
    expect(scrollTop).toBe(1800);
  });
});

describe("a thread the browser pulls back, its content shorter for a moment", () => {
  /** `b` loses its text, then has another; the scroll is told before or after what is drawn. */
  const redraw = (told: () => void) => {
    heights.b = 100;
    card.scrollTop = scrollTop;
    told();
    grow("b", 1080);
  };
  const scrolled = () => listeners.get("scroll")!({ target: card });

  it("keeps the place it was given, at its end or on a part", () => {
    for (const told of [scrolled, () => redrawn(), () => resized()]) {
      for (const [start, place] of [
        ["end", 1580],
        ["head", 1000],
      ] as const) {
        const scroll = attached({ a: 1000, b: 1000 });
        scroll.open("b", null, start);
        redraw(told);
        scrolled();
        expect(scrollTop).toBe(place);
        expect(scroll.isFollowing()).toBe(start === "end");
      }
    }
  });

  it("keeps the place it was given as its lines wrap anew, longer then shorter", () => {
    for (const [start, place] of [
      ["end", 1700],
      ["head", 1000],
    ] as const) {
      const scroll = attached({ a: 1000, b: 1000 });
      scroll.open("b", null, start);
      // Wider, then the panel docks beside it: told once both are drawn.
      heights.b = 100;
      card.scrollTop = scrollTop;
      heights.b = 1200;
      card.clientWidth = 400;
      listeners.get("scroll")!({ target: card });
      resized();
      expect(scrollTop).toBe(place);
      expect(scroll.isFollowing()).toBe(start === "end");
      card.clientWidth = 600;
    }
  });

  it("gives its reader back the place they scrolled to, above its end", () => {
    const scroll = attached({ a: 1000, b: 1000 });
    scroll.open("b", null, "end");
    scrollTo(1400);
    redraw(scrolled);
    expect(scrollTop).toBe(1400);
    expect(scroll.isFollowing()).toBe(false);
  });
});

describe("a scroll told once what is above has grown", () => {
  const scrolled = () => listeners.get("scroll")!({ target: card });
  /** What hears of it first: what was drawn, what was measured, or the scroll itself. */
  const orders = { drawn: () => redrawn(), measured: () => resized(), scrolled };

  for (const [first, hears] of Object.entries(orders)) {
    it(`moves the reader by what they scroll, from the end or above it (${first} first)`, () => {
      const scroll = attached({ a: 1000, b: 1000, c: 1000 });
      scroll.open("c", null, "end");
      for (const [scrolledTo, stands] of [
        [2300, 3100],
        [2900, 3700],
      ] as const) {
        card.scrollTop = scrolledTo;
        heights.a! += 800;
        hears();
        scrolled();
        resized();
        expect(scrollTop).toBe(stands);
        expect(scroll.isFollowing()).toBe(false);
      }
    });

    it(`moves them so as what they read is drawn anew (${first} first)`, () => {
      const scroll = attached({ a: 1000, b: 1000, c: 1000 });
      scroll.open("c", null, "end");
      let drawn = true;
      const line = elementAt(
        () => offsetOf("b") + 700,
        () => 20,
        () => drawn,
      );
      under = Object.assign(line, { parentElement: partOf("b") });
      scrollTo(1700);
      under = null;
      card.scrollTop = 1500;
      drawn = false;
      heights.a = 1800;
      hears();
      scrolled();
      expect(scrollTop).toBe(2300);
    });

    it(`takes them to the end they come down to (${first} first)`, () => {
      const scroll = attached({ a: 1000, b: 1000 });
      scroll.open("b", null, "end");
      scrollTo(1000);
      card.scrollTop = 1500;
      heights.a = 1800;
      hears();
      scrolled();
      resized();
      expect([scrollTop, scroll.isFollowing()]).toEqual([2300, true]);
    });
  }
});

describe("a block of the thread that scrolls by itself", () => {
  it("moves nothing else, neither at once nor at the reader's next scroll", () => {
    const scroll = attached({ a: 1000, b: 1000 });
    scroll.open("b", null, "end");
    let inner = 0;
    const line = elementAt(
      () => 1400 - inner,
      () => 20,
      () => true,
    );
    under = Object.assign(line, { parentElement: partOf("b") });
    for (const top of [1400, 1300]) {
      scrollTo(top);
      inner += 60;
      listeners.get("scroll")!({ target: line });
      resized();
      expect(scrollTop).toBe(top);
    }
  });
});

describe("a scroll that comes with no gesture: find in page, a screen reader", () => {
  it("moves the reader, what is drawn before it is told included", () => {
    for (const drawn of [() => redrawn(), () => resized(), () => {}]) {
      const scroll = attached({ a: 1000, b: 1000 });
      scroll.open("b", null, "end");
      card.scrollTop = 400;
      heights.b = 1300;
      drawn();
      listeners.get("scroll")!({ target: card });
      expect(scrollTop).toBe(400);
      expect(scroll.isFollowing()).toBe(false);
      grow("b", 1400);
      expect(scrollTop).toBe(400);
    }
  });

  it("moves the reader before the next run takes the end", () => {
    const scroll = attached({ a: 1000, b: 1000 });
    scroll.open("b", null, "end", true);
    card.scrollTop = 400;
    heights.c = 300;
    scroll.open("c", null, "end", true);
    expect(scrollTop).toBe(400);
  });
});

describe("a thread opened on a run", () => {
  it("stands on its head while what is above loads, until the reader scrolls", () => {
    attached({ a: 1000, b: 1000, c: 1000 }).open("b", null, "head");
    expect(scrollTop).toBe(1000);
    grow("a", 1400);
    expect(scrollTop).toBe(1400);
    // Past the head of `b`: it is what is read that holds, not where the thread was opened.
    scrollTo(1500);
    grow("a", 1600);
    expect(scrollTop).toBe(1700);
  });

  it("goes on following the end it opened on once another run comes after it", () => {
    const scroll = attached({ a: 1000, b: 1000 });
    scroll.open("b", null, "end");
    heights.c = 400;
    scroll.open("b", null, "run");
    expect(scrollTop).toBe(1900);
  });

  it("does not move for the same run opened again, nor for the thread's own run going on", () => {
    const scroll = attached({ a: 1000, b: 1000 });
    scroll.open("b", null, "head");
    scrollTo(300);
    scroll.open("b", null, "end");
    expect(scrollTop).toBe(300);
  });

  it("moves for another run only when its top is out of view", () => {
    const scroll = attached({ a: 600, b: 100, c: 1000 });
    scroll.open("a", null, "run");
    scrollTo(300);
    scroll.open("b", null, "run");
    expect(scrollTop).toBe(300);
    scroll.open("a", null, "run");
    expect(scrollTop).toBe(0);
    scroll.open("c", null, "run");
    expect(scrollTop).toBe(692);
    // It goes on, or waits for the reader: there is something to follow.
    scrollTo(300);
    scroll.open("b", null, "end");
    expect(scrollTop).toBe(1200);
  });

  it("does not move for a run picked in the thread, wherever its top is, once", () => {
    const scroll = attached({ a: 600, b: 1000 });
    scroll.open("b", null, "end");
    for (const start of ["run", "end"] as const) {
      scrollTo(300);
      scroll.pick("a");
      scroll.open("a", null, start);
      expect(scrollTop).toBe(300);
      scroll.open("b", null, "end");
      expect(scrollTop).toBe(1100);
    }
  });

  it("does not move for being hidden, then shown again where it was", () => {
    const scroll = attached({ a: 1000, b: 1000 });
    scroll.open("b", null, "head");
    scrollTo(300);
    scroll.attach(card as unknown as HTMLElement)();
    scroll.attach(card as unknown as HTMLElement);
    scroll.open("b", null, "head");
    expect(scrollTop).toBe(300);
  });

  it("goes to the end for the next run, sent from where the reader stood", () => {
    const scroll = attached({ a: 1000, b: 1000 });
    scroll.open("b", null, "head");
    scrollTo(300);
    heights.c = 400;
    scroll.open("c", null, "end");
    expect(scrollTop).toBe(1900);
  });
});

describe("a thread opened on a run among others", () => {
  it("stands as high as the thread allows, whatever is read above it, then stays under the top", () => {
    const scroll = attached({ "~": 300 });
    scroll.open("c", null, "run");
    expect(scrollTop).toBe(0);
    // Its exchange is read, then the runs near the screen, in any order.
    heights = { a: 300, b: 300, c: 300 };
    resized();
    const stands: number[] = [];
    // Its scroll stopped by the end of the thread is told as any other, and is not the reader's.
    const read = (id: string, height: number) => {
      listeners.get("scroll")!({ target: card });
      grow(id, height);
      stands.push(scrollTop, card.scrollHeight - total());
    };
    read("b", 1000);
    read("c", 450);
    read("a", 700);
    expect(stands).toEqual([1100, 0, 1250, 0, 1650, 0]);
    read("c", 900);
    read("c", 1400);
    read("a", 800);
    expect(stands.slice(6)).toEqual([1692, 0, 1692, 0, 1792, 0]);
  });

  it("shows all that is above the first one, and that one alone once others come over it", () => {
    const scroll = attached({ "~": 40, b: 100 });
    scroll.open("b", null, "run");
    expect([scrollTop, card.scrollHeight]).toEqual([0, 500]);
    // To be stopped there is not a scroll of the reader's.
    listeners.get("scroll")!({ target: card });
    heights = { a: 1000, b: 600 };
    resized();
    expect(scrollTop).toBe(992);
  });

  it("offers no way back to an end that is in view", () => {
    const scroll = attached({ a: 100, b: 100 });
    scroll.open("a", null, "run");
    expect(scroll.isAway()).toBe(false);
    grow("b", 900);
    expect(scroll.isAway()).toBe(true);
  });
});

describe("what is read above the end", () => {
  /** What part `of` draws until its transcript is read, `under` the top of the card. */
  const placeholder = (of: string) => {
    let drawn = true;
    let over = 100;
    const at = elementAt(
      () => offsetOf(of) + over,
      () => 200,
      () => drawn,
    );
    under = Object.assign(at, { parentElement: partOf(of) });
    return {
      /** What the person said is read before it. */
      pushed: (by: number) => {
        over += by;
        grow(of, heights[of]! + by);
      },
      read: () => {
        drawn = false;
        under = null;
      },
    };
  };

  it("stays when its run is read in the place of what held it, those above it then too", () => {
    const scroll = attached({ a: 300, b: 300, c: 300, d: 1000 });
    scroll.open("d", null, "run");
    const { pushed, read } = placeholder("c");
    scrollTo(750);
    // The run above is read first, then both in one go.
    grow("b", 500);
    expect(scrollTop).toBe(950);
    pushed(50);
    expect(scrollTop).toBe(1000);
    read();
    heights.b = 600;
    grow("c", 900);
    expect(scrollTop).toBe(1100);
    grow("a", 1000);
    expect(scrollTop).toBe(1800);
  });

  it("stays between two runs, whichever above is read", () => {
    const scroll = attached({ a: 300, b: 300, c: 1000 });
    scroll.open("c", null, "run");
    under = column;
    scrollTo(290);
    grow("a", 800);
    expect(scrollTop).toBe(790);
  });
});

describe("a text formatted as it is read", () => {
  it("stays under the top, whatever its run's other texts then take", () => {
    const scroll = attached({ a: 1000, b: 1000 });
    scroll.open("b", null, "end");
    let above = 300;
    let raw = true;
    const row = elementAt(
      () => 1000 + above,
      () => 400,
      () => true,
    );
    const text = elementAt(
      () => 1000 + above,
      () => 400,
      () => raw,
    );
    under = Object.assign(text, {
      parentElement: Object.assign(row, { parentElement: partOf("b") }),
    });
    scrollTo(1400);
    raw = false;
    under = row;
    above = 1000;
    heights.b = 1800;
    redrawn();
    expect(scrollTop).toBe(2100);
  });
});

describe("a thread opened on an entry", () => {
  it("centers it once it is drawn, and holds it, whatever the run does", () => {
    const scroll = attached({ a: 1000, b: 2000 });
    scroll.open("b", "7", "end");
    expect(scrollTop).toBe(0);
    entries = { "7": { part: "b", at: 1000, height: 100 } };
    resized();
    expect(scrollTop).toBe(1800);
    grow("a", 1200);
    expect(scrollTop).toBe(2000);
  });

  it("gives it the focus of the link, once, and takes none from the reader", () => {
    const line = { "7": { part: "b", at: 1000, height: 100 } };
    const scroll = attached({ a: 1000, b: 2000 });
    scroll.open("b", "7", "end");
    expect(focused).toBe("");
    entries = line;
    resized();
    expect(focused).toBe("line 7");
    focused = "";
    grow("a", 1200);
    expect(focused).toBe("");
    // The link is still there for a moment when its panel closes on the line it names.
    focused = "link";
    scroll.open("b", null, "end");
    scroll.open("b", "7", "end");
    expect(focused).toBe("line 7");
    // The reader went elsewhere before it was drawn.
    for (const leave of [() => void (focused = "search"), () => scrollTo(100)]) {
      entries = {};
      focused = "";
      scroll.open("b", null, "end");
      scroll.open("b", "7", "end");
      leave();
      const before = focused;
      entries = line;
      resized();
      expect(focused).toBe(before);
    }
  });

  it("leaves it where it is when the reader has it in view already", () => {
    const scroll = attached({ a: 1000, b: 2000 });
    entries = {
      "7": { part: "b", at: 1000, height: 100 },
      "8": { part: "b", at: 1150, height: 20 },
      "9": { part: "b", at: 1300, height: 20 },
    };
    scroll.open("b", "7", "end");
    expect(scrollTop).toBe(1800);
    scroll.open("b", "8", "end");
    expect(scrollTop).toBe(1800);
    // Past the end of what is seen.
    scroll.open("b", "9", "end");
    expect(scrollTop).toBe(2060);
  });

  it("goes on following the end while the line it is on is in view, and leaves it for one that is not", () => {
    const scroll = attached({ a: 1000, b: 2000 });
    entries = {
      "7": { part: "b", at: 1900, height: 20 },
      "8": { part: "b", at: 1000, height: 20 },
    };
    scroll.open("b", null, "end");
    scroll.open("b", "7", "end");
    grow("b", 2100);
    expect(scrollTop).toBe(2600);
    scroll.open("b", "8", "end");
    grow("b", 2200);
    expect(scrollTop).toBe(1760);
  });

  it("does not move for the line the reader pressed", () => {
    const scroll = attached({ a: 1000, b: 2000 });
    entries = { "7": { part: "b", at: 990, height: 40 } };
    scroll.open("b", null, "head");
    scrollTo(2000);
    press(entryOf("7")!, null);
    scroll.open("b", "7", "head");
    expect(scrollTop).toBe(2000);
  });

  it("gives it the focus the head of its panel has for want of a line", () => {
    for (const head of ["tab", "back"]) {
      const scroll = attached({ a: 1000, b: 2000 });
      entries = { "7": { part: "b", at: 1000, height: 100 } };
      focused = head;
      scroll.open("b", "7", "end");
      expect(focused).toBe("line 7");
    }
  });

  it("holds the line whose detail is opened, whatever folds above it", () => {
    const scroll = attached({ a: 1000, b: 2000 });
    entries = {
      "7": { part: "b", at: 1000, height: 100 },
      "9": { part: "b", at: 1200, height: 20 },
    };
    scroll.open("b", "7", "end");
    press(entryOf("9")!, null);
    // The address names it now, not for the thread to move; the group of the one linked to folds.
    scroll.open("b", null, "end");
    entries["9"]!.at = 1100;
    resized();
    expect(scrollTop).toBe(1700);
  });
});

describe("a thread opened on a question", () => {
  it("stands on the head of a card taller than the view, the last of it below", () => {
    const scroll = attached({ a: 1000, b: 300 });
    scroll.open("b", null, "question");
    // Until the card is drawn, the end: nothing above is shown in passing.
    expect(scrollTop).toBe(800);
    grow("?b", 900);
    expect(scrollTop).toBe(1300);
    grow("a", 1200);
    expect(scrollTop).toBe(1500);
    expect(scroll.isFollowing()).toBe(false);
  });

  it("is left by who no longer sees it, not by who reads within it, and gone back to", () => {
    const scroll = attached({ a: 1000, b: 300, "?b": 900 });
    scroll.open("b", null, "question");
    expect(scroll.isAway()).toBe(false);
    // Within it, then above, its head still in view.
    for (const at of [1500, 900]) {
      scrollTo(at);
      expect(scroll.isAway()).toBe(false);
    }
    const told: boolean[] = [];
    scroll.subscribe(() => told.push(scroll.isAway()));
    scrollTo(100);
    scroll.toQuestion("b");
    expect(told).toEqual([true, false]);
    // What unfolds above pushes it out of view.
    scrollTo(900);
    heights.b = 700;
    resized();
    expect(scroll.isAway()).toBe(true);
  });

  it("shows whole a card that fits", () => {
    const scroll = attached({ a: 1000, b: 300, "?b": 200 });
    scroll.open("b", null, "question");
    expect(scrollTop).toBe(1000);
  });

  it("follows the run watched to the question it stops on, never who reads above", () => {
    const watched = attached({ a: 1000, b: 300 });
    watched.open("b", null, "end");
    heights["?b"] = 900;
    watched.open("b", null, "question");
    expect(scrollTop).toBe(1300);

    const read = attached({ a: 1000, b: 300 });
    read.open("b", null, "end");
    scrollTo(100);
    heights["?b"] = 900;
    read.open("b", null, "question");
    expect(scrollTop).toBe(100);
    expect([watched.isAway(), read.isAway()]).toEqual([false, true]);
    // Asked for by name.
    read.toQuestion("b");
    expect(scrollTop).toBe(1300);
  });
});

describe("the focus, on a link that goes away with the run it was on", () => {
  it("lands on the run opened, its question first, the thread where it stands", () => {
    const scroll = attached({ a: 1000, b: 700 });
    scroll.open("b", null, "head");
    // The page opens: nothing was pressed.
    expect(focused).toBe("");
    heights = { a: 1000, c: 700 };
    scroll.open("c", null, "head");
    expect(focused).toBe("c");
    focused = "";
    heights = { a: 1000, d: 700, "?d": 100 };
    scroll.open("d", null, "question");
    expect(focused).toBe("?d");
  });

  it("stays where it is when it is still there", () => {
    const scroll = attached({ a: 1000, b: 700, c: 700 });
    scroll.open("b", null, "head");
    focused = "the message box";
    scroll.open("c", null, "end");
    expect(focused).toBe("the message box");
  });
});

describe("a version taking the place of another", () => {
  it("stands where the other was, its shorter part being read included", () => {
    const scroll = attached({ a: 1000, b: 700 });
    scroll.open("b", null, "end");
    expect(scrollTop).toBe(1200);
    scroll.hold("b", "c", "next");
    heights = { a: 1000, c: 100 };
    // The browser cannot stand past the end of a shorter thread.
    card.scrollTop = scrollTop;
    scroll.open("c", null, "end");
    grow("c", 900);
    expect(scrollTop).toBe(1200);
    grow("a", 1100);
    expect(scrollTop).toBe(1300);
  });

  it("gives what comes at its end the room under it, whoever scrolled there included", () => {
    const scroll = attached({ a: 1000, b: 700 });
    scroll.open("b", null, "end");
    scroll.hold("b", "c", "next");
    heights = { a: 1000, c: 100 };
    scroll.open("c", null, "end");
    scrollTo(1100);
    scrollTo(1200);
    heights.d = 300;
    resized();
    expect([scrollTop, card.scrollHeight]).toEqual([1200, 1700]);
    scroll.follow(true);
    expect([scrollTop, card.scrollHeight]).toEqual([900, 1400]);
  });

  it("stays where it is until the run is read, whatever the address says meanwhile", () => {
    const scroll = attached({ a: 1000, b: 700, c: 700 });
    scroll.open("b", "7", "head");
    scrollTo(1100);
    scroll.hold("b", "d", "next");
    scroll.open("b", null, "head");
    expect([scrollTop, focused]).toEqual([1100, ""]);
    heights = { a: 1000, d: 900 };
    scroll.open("d", null, "head");
    expect([scrollTop, focused]).toEqual([1100, "next"]);
  });

  it("leaves the focus on the button pressed, or on the other at an end", () => {
    const scroll = attached({ a: 1000, b: 700, c: 700 });
    scroll.open("b", null, "head");
    scroll.hold("b", "c", "next");
    scroll.open("c", null, "head");
    expect(focused).toBe("next");
    steps[1]!.enabled = false;
    scroll.hold("c", "b", "next");
    scroll.open("b", null, "head");
    expect(focused).toBe("previous");
  });
});
