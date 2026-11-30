// SPDX-License-Identifier: Apache-2.0

import { useCallback, useSyncExternalStore } from "react";

/** Tailwind's `md` breakpoint and wider: where a panel overlay draws its rail beside the page. */
export const MD_AND_UP = "(min-width: 768px)";

/** Tailwind's `lg` breakpoint and wider. */
export const LG_AND_UP = "(min-width: 1024px)";

/** Live `matchMedia` match; `false` where there is no window (static markup). */
export function useMediaQuery(query: string): boolean {
  // Stable per query, or React would unsubscribe and subscribe again on every render.
  const subscribe = useCallback(
    (onChange: () => void) => {
      const mql = window.matchMedia(query);
      mql.addEventListener("change", onChange);
      return () => mql.removeEventListener("change", onChange);
    },
    [query],
  );
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(query).matches,
    () => false,
  );
}
