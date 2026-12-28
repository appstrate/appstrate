// SPDX-License-Identifier: Apache-2.0

import { useLayoutEffect, useRef, type RefObject } from "react";
import { focusVersionStep, type VersionStep } from "@appstrate/ui/transcript/version-step";

/** How far from the end still counts as at the end, in px. */
const AT_END_SLACK = 40;

/** Where the page stands: at the end, or `lead` px past the top of message `id`. */
type Stand = "end" | { id: string; lead: number };

/** The id of a message's element, which the scroll finds it by. */
export const threadMessageId = (messageId: string) => `message-${messageId}`;

const topIn = (thread: HTMLElement, el: Element) =>
  el.getBoundingClientRect().top - thread.getBoundingClientRect().top;

function standAt(thread: HTMLElement | null, stand: Stand | null) {
  const page = thread?.closest("main");
  if (!page || !stand) return;
  const message = stand === "end" ? null : document.getElementById(threadMessageId(stand.id));
  page.scrollTop =
    stand !== "end" && message ? topIn(thread!, message) + stand.lead : page.scrollHeight;
}

/**
 * Scrolls the shell's `<main>` for a thread of messages, as its content loads and arrives: at the
 * message the address names until the reader scrolls, else at the end while they do not leave it.
 * Anywhere else nothing moves. Returns what to call before a message takes the place of another:
 * the new one then stands where the other was, the focus on the button that was pressed.
 */
export function useThreadScroll(
  threadRef: RefObject<HTMLElement | null>,
  messageId: string | null,
): (fromId: string, toId: string, step: VersionStep) => void {
  const stand = useRef<Stand | null>(null);
  const pressed = useRef<VersionStep | null>(null);

  useLayoutEffect(() => {
    const held = stand.current;
    if (messageId === null) stand.current = "end";
    else if (!held || held === "end" || held.id !== messageId) {
      stand.current = { id: messageId, lead: 0 };
    }
    standAt(threadRef.current, stand.current);
    if (messageId === null || pressed.current === null) return;
    focusVersionStep(document.getElementById(threadMessageId(messageId)), pressed.current);
    pressed.current = null;
  }, [threadRef, messageId]);

  useLayoutEffect(() => {
    const thread = threadRef.current;
    const page = thread?.closest("main");
    if (!thread || !page) return;
    let last = page.scrollTop;
    const atEnd = () => page.scrollHeight - page.scrollTop - page.clientHeight < AT_END_SLACK;
    const onScroll = () => {
      const top = page.scrollTop;
      if (stand.current === null || stand.current === "end") {
        if (atEnd()) stand.current = "end";
        // Content growing under the reader moves the end away, never the page up.
        else if (top < last) stand.current = null;
      }
      last = top;
    };
    // The page scrolls by itself too: only the reader's own gestures leave the message.
    const onGesture = () => {
      if (stand.current && stand.current !== "end") stand.current = atEnd() ? "end" : null;
    };
    // What the reader unfolds stays under their pointer.
    const onClick = (event: MouseEvent) => {
      if ((event.target as Element).closest("[aria-expanded]")) stand.current = null;
    };
    const gestures = ["wheel", "touchmove", "pointerdown", "keydown"] as const;
    page.addEventListener("scroll", onScroll, { passive: true });
    page.addEventListener("click", onClick);
    for (const gesture of gestures) page.addEventListener(gesture, onGesture, { passive: true });
    const observer = new ResizeObserver(() => standAt(thread, stand.current));
    observer.observe(thread);
    observer.observe(page);
    return () => {
      observer.disconnect();
      page.removeEventListener("scroll", onScroll);
      page.removeEventListener("click", onClick);
      for (const gesture of gestures) page.removeEventListener(gesture, onGesture);
    };
  }, [threadRef]);

  return (fromId, toId, step) => {
    const thread = threadRef.current;
    const page = thread?.closest("main");
    if (!page) return;
    const from = document.getElementById(threadMessageId(fromId));
    if (from) stand.current = { id: toId, lead: page.scrollTop - topIn(thread!, from) };
    pressed.current = step;
  };
}
