// SPDX-License-Identifier: Apache-2.0

/**
 * What the thread keeps on screen instead of following its bottom: the message whose version is
 * changed, while the other version and what followed it are drawn, and the head of a question, or of
 * a message being edited, that its bottom would leave out of view.
 */

import {
  createContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useAuiState } from "@assistant-ui/react";
import { useConversationPath } from "./conversation-path.ts";
import { useLatest } from "./use-latest.ts";

/** The element of the message `turnId`, which carries `turnAnchor(turnId)`. */
export const turnAnchor = (turnId: string | null | undefined) =>
  turnId ? { "data-turn": turnId } : {};
export const ANCHOR = "[data-turn]";

export type Direction = "previous" | "next";

/** Where the version `turnId` goes on screen once shown, and the button that asked for it. */
interface Place {
  turnId: string;
  offset: number;
  direction: Direction;
}

interface ThreadPlace {
  keep: (place: Place) => void;
  /** Shows `card`, just drawn in a thread at its bottom, from its head. Once for each `key`. */
  showHead: (card: Element, key: string) => void;
}

export const PlaceContext = createContext<ThreadPlace>({ keep: () => {}, showHead: () => {} });
export const PlaceProvider = PlaceContext.Provider;

export const offsetIn = (viewport: Element, element: Element) =>
  element.getBoundingClientRect().top - viewport.getBoundingClientRect().top;

/** Left above a card shown from its head. */
const HEAD_MARGIN = 8;

/** Calls `then` once the frame that draws what was just rendered is over. */
function afterNextFrame(then: () => void) {
  let frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(then);
  });
  return () => cancelAnimationFrame(frame);
}

/** `keeping`: the thread must not follow its bottom meanwhile. */
export function useThreadPlace() {
  const viewport = useRef<HTMLDivElement>(null);
  const [card, setCard] = useState<Element | null>(null);
  const shown = useRef<string | null>(null);
  const [place, setPlace] = useState<Place | null>(null);
  // Read only meanwhile: the whole thread must not be drawn again on every streamed piece.
  const messages = useAuiState((s) => (place ? s.thread.messages : null));
  const { switchingTo } = useConversationPath();

  useLayoutEffect(() => {
    const scroller = viewport.current;
    if (!place || !scroller) return;
    const shown = [...scroller.querySelectorAll<HTMLElement>(ANCHOR)].find(
      (element) => element.dataset.turn === place.turnId,
    );
    if (!shown) return;
    scroller.scrollTop += offsetIn(scroller, shown) - place.offset;
    const buttons = [...shown.querySelectorAll<HTMLButtonElement>("[data-version]")];
    const pressed = buttons.find((button) => button.dataset.version === place.direction);
    const target = pressed?.disabled ? buttons.find((button) => !button.disabled) : pressed;
    target?.focus({ preventScroll: true });
  }, [messages, place]);

  // Shown, or refused: the thread follows its bottom again.
  useEffect(() => {
    if (!place || switchingTo !== null) return;
    return afterNextFrame(() => setPlace(null));
  }, [place, switchingTo]);

  const getPlace = useLatest(place);
  const showHead = useCallback(
    (card: Element, key: string) => {
      // Not the ref: a card of the conversation that opens is drawn before it is set.
      const scroller = card.closest("[data-thread-viewport]");
      if (!scroller || shown.current === key || getPlace()) return;
      shown.current = key;
      // At the bottom of the thread, would the head be out of view?
      const bottom = scroller.scrollHeight - scroller.clientHeight;
      if (scroller.scrollTop + offsetIn(scroller, card) - HEAD_MARGIN < bottom) setCard(card);
    },
    [getPlace],
  );
  // In a frame of its own: the thread asks for one to open on its bottom. Scrolled up from there,
  // it follows it again only once the person is back at it.
  useLayoutEffect(() => {
    if (!card) return;
    let release = () => {};
    const frame = requestAnimationFrame(() => {
      const scroller = viewport.current;
      if (scroller) scroller.scrollTop += offsetIn(scroller, card) - HEAD_MARGIN;
      release = afterNextFrame(() => setCard(null));
    });
    return () => {
      cancelAnimationFrame(frame);
      release();
    };
  }, [card]);

  const thread = useMemo((): ThreadPlace => ({ keep: setPlace, showHead }), [showHead]);
  return { viewport, keeping: place !== null || card !== null, thread };
}
