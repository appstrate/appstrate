// SPDX-License-Identifier: Apache-2.0

/** A text the model wrote, wherever it is read: typed as it comes, in the host's markdown. */

import { useContext, useEffect, useRef, useState } from "react";
import { TranscriptMarkdownContext } from "./transcript-markdown.ts";

/** How long the typing takes to write what it holds: it trails what arrives by as much. */
const TRAIL_MS = 150;

/**
 * The longest a character waits for its turn, so the slowest the typing goes: 100 characters a second,
 * under what any model writes. Faster, it would catch up with each packet, then stand still.
 */
const CHAR_MS = 10;

const stillPreferred = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * `text` as far as it is typed: what is there at first is drawn at once, what it grows by a few
 * characters a frame, so that the packets it comes in read as one text.
 */
function useTyped(text: string): string {
  const [typed, setTyped] = useState(text);
  // When its last character was typed, while some are left.
  const typedAt = useRef<number | null>(null);
  // Another text, not more of this one.
  if (!text.startsWith(typed)) setTyped(text);
  useEffect(() => {
    const left = text.length - typed.length;
    if (left <= 0) {
      typedAt.current = null;
      return;
    }
    const at = (typedAt.current ??= performance.now());
    const pace = Math.min(CHAR_MS, TRAIL_MS / left);
    let frame = requestAnimationFrame(function type() {
      const due = Math.floor((performance.now() - at) / pace);
      const count = stillPreferred() ? left : Math.min(left, due);
      if (count < 1) {
        frame = requestAnimationFrame(type);
        return;
      }
      typedAt.current = at + count * pace;
      setTyped(text.slice(0, typed.length + count));
    });
    return () => cancelAnimationFrame(frame);
  }, [text, typed]);
  return typed;
}

export function ModelText({ text }: { text: string }) {
  const markdown = useContext(TranscriptMarkdownContext);
  const typed = useTyped(text);
  return markdown ? markdown(typed) : <p className="break-words whitespace-pre-wrap">{typed}</p>;
}
