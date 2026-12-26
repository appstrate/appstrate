// SPDX-License-Identifier: Apache-2.0

import { useCallback, useRef } from "react";

/** A focus asked for before the element it goes to is drawn. */
export function useFocusWhenDrawn<E extends HTMLElement>() {
  const asked = useRef(false);
  const element = useRef<E>(null);
  const attach = useCallback((drawn: E | null) => {
    element.current = drawn;
    if (!drawn || !asked.current) return;
    asked.current = false;
    drawn.focus();
  }, []);
  const ask = useCallback(() => {
    if (element.current) element.current.focus();
    else asked.current = true;
  }, []);
  return { attach, ask };
}
