// SPDX-License-Identifier: Apache-2.0

import { focusVersionStep, type VersionStep } from "@appstrate/ui/transcript/version-step";

/** How far from the end still counts as at the end, in px. */
const AT_END_SLACK = 40;

/** Where the reader stands: at the end, or with an element at a height of what they see. */
type Stand = "end" | { find: () => Element | null; at: number | "center" };

/** What of the thread a run holds: its own part, or the card of the question it asked. */
export const threadPartId = (runId: string) => `part-${runId}`;
export const threadQuestionId = (runId: string) => `question-${runId}`;

const byId = (id: string) => () => document.getElementById(id);

/**
 * Scrolls a thread, and nothing else does: it keeps the reader where they stand while what is above
 * loads, unfolds or is measured, and at the end while they stay there. A gesture of theirs moves them.
 */
export function createThreadScroll() {
  let scroller: HTMLElement | null = null;
  let stand: Stand = "end";
  let opened: { runId: string; entryId: string | null } | null = null;
  /** A version was asked for: the run it opens takes the place already held. */
  let asked: { step: VersionStep; in: () => Element | null } | null = null;
  /** The last scroll offset written or seen: another one is the reader's doing. */
  let last = 0;
  /** How tall the content was then. */
  let height = 0;
  const listeners = new Set<() => void>();

  const top = (el: Element) =>
    el.getBoundingClientRect().top - scroller!.getBoundingClientRect().top;
  const take = (next: Stand) => {
    const moved = (stand === "end") !== (next === "end");
    stand = next;
    if (moved) for (const listener of listeners) listener();
  };

  const settle = () => {
    if (!scroller) return;
    if (stand === "end") scroller.scrollTop = scroller.scrollHeight;
    else {
      const el = stand.find();
      if (el?.isConnected) {
        const at =
          stand.at === "center"
            ? Math.max(0, (scroller.clientHeight - el.getBoundingClientRect().height) / 2)
            : stand.at;
        const by = top(el) - at;
        if (Math.abs(by) >= 1) scroller.scrollTop += by;
      }
    }
    last = scroller.scrollTop;
    height = scroller.scrollHeight;
  };

  /** On `el`, where it is now. */
  const holdElement = (el: Element) => take({ find: () => el, at: top(el) });
  const holdWhatIsRead = () => {
    const { left, top: edge, width } = scroller!.getBoundingClientRect();
    const el = document.elementFromPoint(left + width / 2, edge + 1);
    if (el && el !== scroller && scroller!.contains(el)) holdElement(el);
  };

  const onScroll = () => {
    const { scrollTop, scrollHeight, clientHeight } = scroller!;
    if (Math.abs(scrollTop - last) <= 1) return;
    // The browser pulled the offset back under a content cut short: no gesture of the reader.
    if (stand === "end" && scrollHeight !== height) return settle();
    last = scrollTop;
    if (scrollHeight - scrollTop - clientHeight < AT_END_SLACK) take("end");
    else holdWhatIsRead();
  };
  /** What the reader unfolds stays under their pointer. */
  const onClick = (event: Event) => {
    const fold = (event.target as Element).closest("[aria-expanded]");
    if (fold && !(stand === "end" && fold.getAttribute("aria-expanded") === "true")) {
      holdElement(fold);
    }
  };

  return {
    attach(element: HTMLElement) {
      scroller = element;
      element.addEventListener("scroll", onScroll, { passive: true });
      element.addEventListener("click", onClick);
      const observer = new ResizeObserver(settle);
      observer.observe(element);
      for (const child of element.children) observer.observe(child);
      return () => {
        observer.disconnect();
        element.removeEventListener("scroll", onScroll);
        element.removeEventListener("click", onClick);
        scroller = null;
      };
    },
    /**
     * Stands on the entry a link names (`entryId`), else, when the run opened is another, at the end
     * (`atEnd`) or on the head of its part.
     */
    open(runId: string, entryId: string | null, atEnd: boolean) {
      const before = opened;
      opened = { runId, entryId };
      const another = before?.runId !== runId;
      if (entryId !== null) {
        if (another || before?.entryId !== entryId) {
          const line = `#${CSS.escape(threadPartId(runId))} [data-entry-id][aria-current]`;
          take({ find: () => document.querySelector(line), at: "center" });
        }
      } else if (another && !asked) {
        take(atEnd ? "end" : { find: byId(threadPartId(runId)), at: 0 });
      }
      settle();
      if (asked) focusVersionStep(asked.in(), asked.step);
      asked = null;
    },
    /** Before a version takes the place of another: `to` will stand where `from` is, the focus on `step`. */
    hold(from: string, to: string, step: VersionStep) {
      const el = byId(from)();
      if (!el || !scroller) return;
      take({ find: byId(to), at: top(el) });
      asked = { step, in: byId(to) };
    },
    /** « Follow the end », or stay where the reader is. */
    follow(end: boolean) {
      if (!scroller) return;
      if (end) take("end");
      else holdWhatIsRead();
      settle();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    isFollowing: () => stand === "end",
  };
}
