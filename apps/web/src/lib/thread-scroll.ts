// SPDX-License-Identifier: Apache-2.0

import { focusVersionStep, type VersionStep } from "@appstrate/ui/transcript/version-step";

/** How far from the end a reader who comes down to it is at the end, in px. */
const AT_END_SLACK = 40;

/** How long after a scroll the next one is of the same move, in ms. */
const SAME_MOVE = 150;

/** What stays free over a run the thread opens on, in px: what `AgentTurn` leaves under the row above it. */
const OVER_RUN = 8;

/**
 * Where the reader stands: at the end, or with an element at a height of what they see. Until it is
 * drawn they do not move, or are at the end (`or`). What they read is held at a height of the screen
 * (`onScreen`): the header above may grow over it. It goes away as its run is read, whose part does not
 * (`within`).
 */
type Stand =
  | "end"
  | {
      find: () => Element | null;
      at: number | "center";
      onScreen?: number;
      or?: "end";
      within?: { part: Element; at: number };
    };

/** What of the thread a run holds: its part, the switch between its versions, the card of the question it asked. */
export const threadPartId = (runId: string) => `part-${runId}`;
export const threadVersionsId = (runId: string) => `versions-${runId}`;
export const threadQuestionId = (runId: string) => `question-${runId}`;

const byId = (id: string) => () => document.getElementById(id);
const PARTS = `[id^="${threadPartId("")}"]`;

/**
 * What a run opens on: its end, the head of its part, the card of the question it waits on, or the first
 * line of the thread. `run`: its part under the top of the screen, or as near it as the thread's end
 * allows, and all that is above when it is the first one.
 */
export type ThreadStart = "end" | "head" | "question" | "top" | "run";

/**
 * Scrolls a thread, and nothing else does: it keeps the reader where they stand while what is above
 * loads, unfolds or is measured, and at the end while they stay there. Whatever else scrolls it is them:
 * the wheel, find in page, a screen reader.
 */
export function createThreadScroll() {
  let scroller: HTMLElement | null = null;
  let stand: Stand = "end";
  let opened: { runId: string; itemId: string | null; start: ThreadStart } | null = null;
  /** A version was asked for: the run it opens takes the place already held. */
  let asked: { step: VersionStep; in: () => Element | null } | null = null;
  /** The run the reader picks in the thread, where they read it. */
  let picked: string | null = null;
  /** The element the thread was last scrolled in: hidden then shown again, it is the same. */
  let attached: HTMLElement | null = null;
  /** A link names a line that is not drawn yet: it takes the focus from the link. */
  let named = false;
  /** The last scroll offset written or seen. */
  let last = 0;
  /** How wide the thread was when last put in its place. */
  let width = 0;
  /** How long it was before the reader came down, and when they last did: « End » glides to that end. */
  let length = 0;
  let down = -Infinity;
  /** What is held keeps its height even where the thread ends too early for it: the room is made. */
  let roomy = false;
  /** What the listeners were last told. */
  let told = { following: true, away: false };
  const listeners = new Set<() => void>();

  const top = (el: Element) =>
    el.getBoundingClientRect().top - scroller!.getBoundingClientRect().top;
  const columnOf = () => (scroller?.firstElementChild ?? null) as HTMLElement | null;
  /** The reader left the end, and neither it nor the question the run waits on is in view. */
  const isAway = () => {
    if (!scroller || stand === "end" || stand.or === "end") return false;
    const column = columnOf();
    const end = column ? top(column) + column.getBoundingClientRect().height : 0;
    if (end - scroller.clientHeight < AT_END_SLACK) return false;
    const question = opened?.start === "question" && byId(threadQuestionId(opened.runId))();
    return !question || top(question) >= scroller.clientHeight;
  };
  const tell = () => {
    const now = { following: stand === "end", away: isAway() };
    if (now.following === told.following && now.away === told.away) return;
    told = now;
    for (const listener of listeners) listener();
  };
  const take = (next: Stand) => {
    stand = next;
    named = false;
    tell();
  };
  /** Has the thread end `height` down at the earliest; its column keeps its size, which is watched. */
  const makeRoom = (height: number) => {
    const column = columnOf();
    if (!column) return;
    const room = height - column.getBoundingClientRect().height;
    column.style.marginBottom = room > 0 ? `${room}px` : "";
  };
  /** {@link take}, wherever the thread was scrolled to until now. */
  const place = (next: Stand, room = false) => {
    take(next);
    if (scroller) last = scroller.scrollTop;
    roomy = room;
    if (!room) makeRoom(0);
  };

  const standOf = (start: ThreadStart, runId: string): Stand => {
    switch (start) {
      case "end":
        return "end";
      case "head":
        return { find: byId(threadPartId(runId)), at: 0 };
      case "question":
        return { find: byId(threadQuestionId(runId)), at: 0, or: "end" };
      case "top":
        return { find: columnOf, at: 0 };
      case "run":
        return {
          find: () => {
            const part = byId(threadPartId(runId))();
            const first = part && scroller?.querySelector(PARTS) === part;
            // Its top has nothing over it: the thread stops at its very top.
            return first ? columnOf() : part;
          },
          at: OVER_RUN,
        };
    }
  };

  /** How far down what they see the reader has the whole of `el`: `null` when they do not. */
  const heightInView = (el: Element | null) => {
    if (!el || !scroller) return null;
    const at = top(el);
    return at >= 0 && at + el.getBoundingClientRect().height <= scroller.clientHeight ? at : null;
  };

  /** The top of run `runId` is on screen: the reader has the run before them. */
  const inView = (runId: string) => {
    const part = byId(threadPartId(runId))();
    return !!part && top(part) >= 0 && top(part) < scroller!.clientHeight;
  };

  /**
   * What led here went away with the focus: `el` takes it. `fromLink`: from the link that is about to
   * go, or from the head of a panel (its tab, its page's way back), which has it for want of a line.
   */
  const takeFocus = (el: Element | null, fromLink = false) => {
    const active = document.activeElement;
    if (
      active === document.body ||
      (fromLink && active?.matches("a, [role=tab], [data-panel-back]"))
    ) {
      (el as HTMLElement | null)?.focus({ preventScroll: true });
    }
  };

  /** On `el`, where it is now. */
  const holdElement = (el: Element) => {
    const part = el.closest(PARTS);
    take({
      find: () => el,
      at: top(el),
      onScreen: el.getBoundingClientRect().top,
      ...(part && { within: { part, at: top(part) } }),
    });
  };
  const holdWhatIsRead = () => {
    const { left, top: edge, width } = scroller!.getBoundingClientRect();
    let el = document.elementFromPoint(left + width / 2, edge + 1);
    // Between two runs: the next one, which moves with what is above it.
    if (el && el === columnOf()) el = [...el.children].find((each) => top(each) >= 0) ?? el;
    if (el && el !== scroller && scroller!.contains(el)) holdElement(el);
  };

  const settle = () => {
    if (!scroller) return;
    if (stand !== "end" && stand.within && !stand.find()?.isConnected) {
      const { part, at } = stand.within;
      if (part.isConnected) {
        scroller.scrollTop += top(part) - at;
        holdWhatIsRead();
      }
    }
    const el = stand === "end" ? null : stand.find();
    if (stand !== "end" && el?.isConnected) {
      if (stand.onScreen !== undefined) {
        stand.at = stand.onScreen - scroller.getBoundingClientRect().top;
      }
      const at =
        stand.at === "center"
          ? Math.max(0, (scroller.clientHeight - el.getBoundingClientRect().height) / 2)
          : stand.at;
      const from = top(el) + scroller.scrollTop - at;
      if (roomy) makeRoom(from > 0 ? from + scroller.clientHeight : 0);
      const by = top(el) - at;
      if (Math.abs(by) >= 1) scroller.scrollTop += by;
      if (stand.within) stand.within.at = top(stand.within.part);
      if (named) takeFocus(el, true);
      named = false;
    } else if (stand === "end" || stand.or === "end") scroller.scrollTop = scroller.scrollHeight;
    last = scroller.scrollTop;
    width = scroller.clientWidth;
    if (performance.now() - down > SAME_MOVE) length = scroller.scrollHeight;
    tell();
  };

  /** The reader stands where they scrolled to since the thread was last put in its place. */
  const look = () => {
    const { scrollTop, scrollHeight, clientHeight, clientWidth } = scroller!;
    // Its lines wrap anew: the browser may have moved it on the way, by no height that is left to read.
    if (clientWidth !== width) return;
    const by = scrollTop - last;
    const moved = Math.abs(by) >= 1;
    if (!moved) return;
    const below = scrollHeight - clientHeight - scrollTop;
    // The browser moves it too: back to the end of what became shorter, and nowhere else. What is drawn
    // has its height at once (`WindowedBlocks`), or that end would be further down by now.
    const pulledBack = by < 0 && below < 1;
    last = scrollTop;
    down = by > 0 ? performance.now() : -Infinity;
    if (pulledBack) return;
    // The end they came down to, whatever was written on the way. The room made under a thread is not
    // its end: what comes there takes it.
    const above = Math.min(length, scrollHeight) - clientHeight - scrollTop;
    if (by > 0 && !columnOf()?.style.marginBottom && above < AT_END_SLACK) take("end");
    else holdWhatIsRead();
  };
  /** What is drawn between the key and the first move it makes is not where it leads. */
  const onKey = () => {
    down = performance.now();
  };
  /** Drawn anew, maybe before the scroll that precedes it is told. */
  const onDrawn = () => {
    look();
    settle();
  };
  /** What the reader unfolds stays under their pointer, and away from the end the line they press. */
  const onClick = (event: Event) => {
    const el = (event.target as Element).closest("[aria-expanded], [data-item-id]");
    if (el && (stand !== "end" || el.getAttribute("aria-expanded") === "false")) holdElement(el);
  };

  return {
    attach(element: HTMLElement) {
      if (element !== attached) opened = null;
      scroller = attached = element;
      last = element.scrollTop;
      width = element.clientWidth;
      // Before the rows hear of it, which are drawn at once and move what is under the top.
      element.addEventListener("scroll", look, { passive: true, capture: true });
      element.addEventListener("click", onClick);
      element.addEventListener("keydown", onKey);
      const observer = new ResizeObserver(onDrawn);
      observer.observe(element);
      for (const child of element.children) observer.observe(child);
      // Before what is drawn is shown, and where the column keeps its size.
      const redrawn = new MutationObserver(onDrawn);
      redrawn.observe(element, { childList: true, subtree: true });
      return () => {
        observer.disconnect();
        redrawn.disconnect();
        element.removeEventListener("scroll", look, { capture: true });
        element.removeEventListener("click", onClick);
        element.removeEventListener("keydown", onKey);
        scroller = null;
      };
    },
    /**
     * Stands on the line a link names (`itemId`), where it is when they have it in view, else at the
     * `start` of the run opened, when it is another the reader did not pick in the thread: under
     * the top of the screen only when its own top is out of view. A run followed to its end is followed to
     * the question it stops on. `follows`: the run opened is the one the thread ends on, and one that
     * comes after it moves nothing.
     */
    open(runId: string, itemId: string | null, start: ThreadStart, follows = false) {
      look();
      const before = opened;
      opened = { runId, itemId, start };
      const another = before?.runId !== runId;
      const version = another && asked?.in() ? asked : null;
      const stops = start === "question" && before?.start !== "question" && stand === "end";
      const seen = !!before && (follows || picked === runId || (start === "run" && inView(runId)));
      if (itemId !== null) {
        if (another || before?.itemId !== itemId) {
          const selector = `[data-item-id="${CSS.escape(itemId)}"]`;
          const find = () => scroller?.querySelector(selector) ?? null;
          if (!another) settle();
          const line = find();
          const at = another ? null : heightInView(line);
          // Nothing moves for who pressed it, nor for who follows the end and has it in view.
          if (!another && line && (stand === "end" ? at !== null : stand.find() === line)) {
            takeFocus(line, true);
          } else {
            place({ find, at: at ?? "center" });
            named = true;
          }
        }
      } else if (another ? !version && !seen : stops) {
        place(standOf(start, runId));
      }
      settle();
      if (version) focusVersionStep(version.in(), version.step);
      else if (before && another) {
        const question = start === "question" && byId(threadQuestionId(runId))();
        takeFocus(question || byId(threadPartId(runId))());
      }
      if (another) asked = picked = null;
    },
    /** Run `runId`, picked in the thread, is about to open: nothing moves. */
    pick(runId: string) {
      picked = runId;
    },
    /** To the question run `runId` waits on, wherever the reader stands. */
    toQuestion(runId: string) {
      place(standOf("question", runId));
      settle();
    },
    /** Before run `to` takes the place of run `from`: its switch will stand where the other's is, the focus on `step`. */
    hold(from: string, to: string, step: VersionStep) {
      const el = byId(threadVersionsId(from))();
      if (!el || !scroller) return;
      const find = byId(threadVersionsId(to));
      place({ find, at: top(el) }, true);
      asked = { step, in: find };
    },
    /** « Follow the end », or stay where the reader is. */
    follow(end: boolean) {
      if (!scroller) return;
      if (end) place("end");
      else holdWhatIsRead();
      settle();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    isFollowing: () => told.following,
    isAway: () => told.away,
  };
}

export type ThreadScroll = ReturnType<typeof createThreadScroll>;
