// SPDX-License-Identifier: Apache-2.0

import { createContext, useContext, useEffect } from "react";
import type { Composer } from "@appstrate/ui/composer/use-composer";

/** Tells the conversation around it (`ConversationDropArea`) where what is dropped on it goes. */
export const DropAreaContext = createContext<(attach: Composer["attach"]) => void>(() => {});

export function useTakesDrops(attach: Composer["attach"]) {
  const offer = useContext(DropAreaContext);
  useEffect(() => {
    offer(attach);
    return () => offer(null);
  }, [offer, attach]);
}
