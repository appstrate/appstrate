// SPDX-License-Identifier: Apache-2.0

/** The space of what is read below, where the address does not name it; `useCurrentSpaceId` answers it. */

import { createContext, useContext } from "react";

export const ReadSpaceContext = createContext<string | null>(null);

export function useReadSpace(): string | null {
  return useContext(ReadSpaceContext);
}
