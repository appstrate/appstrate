// SPDX-License-Identifier: Apache-2.0

import { focusVersionStep, type VersionStep } from "@appstrate/ui/transcript/version-step";

/** How far from the end still counts as at the end, in px. */
const AT_END_SLACK = 40;

/** What a reader scrolls with: the wheel, a finger, a key, the bar. */
const GESTURES = ["wheel", "touchmove", "keydown", "pointerdown"] as const;

/**
 * Where the reader stands: at the end, or with an element at a height of what they see. Until it is
 * drawn they do not move, or are at the end (`or`). What they read is held at a height of the screen
 * (`onScreen`): the header above may grow over it.
 */
type Stand =
  "end" | { find: () => Element | null; at: number | "center"; onScreen?: number; or?: "end" };

/** What of the thread a run holds: its part, its line, the switch between its versions, the card of the question it asked. */
export const threadPartId = (runId: string) => `part-${runId}`;
export const threadLineId = (runId: string) => `line-${runId}`;
export const threadVersionsId = (runId: string) => `versions-${runId}`;
export const threadQuestionId = (runId: string) => `question-${runId}`;

const byId = (id: string) => () => document.getElementById(id);

/** What a run opens on: its end, the head of its part, the card of the question it waits on, or its first line. */
export type ThreadStart = "end" | "head" | "question" | "top";

/**
 * Scrolls a thread, and nothing else does: it keeps the reader where they stand while what is above
 * loads, unfolds or is measured, and at the end while they stay there. A gesture of theirs moves them.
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
  /** How far the thread could be scrolled when it was last put in its place. */
  let reach = 0;
  /** What is held keeps its height even where the thread ends too early for it: the room is made. */
  let roomy = false;
  /** The reader has had a hand on the thread since it was given its place. */
  let touched = false;
  /** What the listeners were last told. */
  let told = { following: true, away: false };
  const listeners = new Set<() => void>();

  const top = (el: Element) =>
    el.getBoundingClientRect().top - scroller!.getBoundingClientRect().top;
  /** The reader left the end, and the question the run waits on is not in view either. */
  const isAway = () => {
    if (!scroller || stand === "end" || stand.or === "end") return false;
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
    const column = scroller?.firstElementChild as HTMLElement | null | undefined;
    if (!column) return;
    const room = height - column.getBoundingClientRect().height;
    column.style.marginBottom = room > 0 ? `${room}px` : "";
  };
  /** {@link take}, until the reader has a hand on the thread again. */
  const place = (next: Stand, room = false) => {
    take(next);
    touched = false;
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
        return { find: () => scroller?.firstElementChild ?? null, at: 0 };
    }
  };

  /** How far down what they see the reader has the whole of `el`: `null` when they do not. */
  const heightInView = (el: Element | null) => {
    if (!el || !scroller) return null;
    const at = top(el);
    return at >= 0 && at + el.getBoundingClientRect().height <= scroller.clientHeight ? at : null;
  };

  /** The line of run `runId` is on screen: the reader has the run before them. */
  const inView = (runId: string) => {
    const line = byId(threadLineId(runId))();
    return !!line && top(line) >= 0 && top(line) < scroller!.clientHeight;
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

  const settle = () => {
    if (!scroller) return;
    const el = stand === "end" ? null : stand.find();
    if (stand !== "end" && el?.isConnected) {
      if (stand.onScreen !== undefined) {
        stand.at = stand.onScreen - scroller.getBoundingClientRect().top;
      }
      const at =
        stand.at === "center"
          ? Math.max(0, (scroller.clientHeight - el.getBoundingClientRect().height) / 2)
          : stand.at;
      if (roomy) makeRoom(top(el) + scroller.scrollTop - at + scroller.clientHeight);
      const by = top(el) - at;
      if (Math.abs(by) >= 1) scroller.scrollTop += by;
      if (named) takeFocus(el, true);
      named = false;
    } else if (stand === "end" || stand.or === "end") scroller.scrollTop = scroller.scrollHeight;
    last = scroller.scrollTop;
    reach = scroller.scrollHeight - scroller.clientHeight;
    tell();
  };

  /** On `el`, where it is now. */
  const holdElement = (el: Element) =>
    take({ find: () => el, at: top(el), onScreen: el.getBoundingClientRect().top });
  const holdWhatIsRead = () => {
    const { left, top: edge, width } = scroller!.getBoundingClientRect();
    const el = document.elementFromPoint(left + width / 2, edge + 1);
    if (el && el !== scroller && scroller!.contains(el)) holdElement(el);
  };

  const onScroll = () => {
    const { scrollTop, scrollHeight, clientHeight } = scroller!;
    if (Math.abs(scrollTop - last) <= 1) return;
    // The browser pulls the offset back under a content that is shorter for a moment.
    if (!touched && scrollHeight - clientHeight !== reach) return settle();
    last = scrollTop;
    if (scrollHeight - scrollTop - clientHeight < AT_END_SLACK) {
      take("end");
      touched = false;
    } else holdWhatIsRead();
  };
  const onGesture = () => {
    touched = true;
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
      element.addEventListener("scroll", onScroll, { passive: true });
      element.addEventListener("click", onClick);
      for (const name of GESTURES) element.addEventListener(name, onGesture, { passive: true });
      const observer = new ResizeObserver(settle);
      observer.observe(element);
      for (const child of element.children) observer.observe(child);
      return () => {
        observer.disconnect();
        element.removeEventListener("scroll", onScroll);
        element.removeEventListener("click", onClick);
        for (const name of GESTURES) element.removeEventListener(name, onGesture);
        scroller = null;
      };
    },
    /**
     * Stands on the line a link names (`itemId`), where it is when they have it in view, else at the
     * `start` of the run opened, when it is another the reader did not pick in the thread: its head
     * only when it is out of view. A run followed to its end is followed to the question it stops on.
     */
    open(runId: string, itemId: string | null, start: ThreadStart) {
      const before = opened;
      opened = { runId, itemId, start };
      const another = before?.runId !== runId;
      const version = another && asked?.in() ? asked : null;
      const stops = start === "question" && before?.start !== "question" && stand === "end";
      const seen =
        !!before && (picked === runId || ((start === "head" || start === "top") && inView(runId)));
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
      } else if (another ? !version && !seen : stops) place(standOf(start, runId));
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
    /**
     * Has `draw` put runs on a side of the thread, what is in view staying where it is: `runId` is the
     * run under the button pressed, whose line keeps its place, or takes the button's when it is new.
     */
    extend(runId: string, draw: () => void) {
      const find = byId(threadLineId(runId));
      const line = find();
      const at = line && top(line);
      draw();
      const drawn = find();
      if (drawn) place({ find, at: at ?? top(drawn) }, true);
      settle();
      // The button went away with the focus.
      byId(threadPartId(runId))()?.focus({ preventScroll: true });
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
