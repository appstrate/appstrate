// SPDX-License-Identifier: Apache-2.0

/** The space a page of « Tous les espaces » names itself; `useCurrentSpaceId` answers it below. */

import { createContext, useContext } from "react";

export const ReadSpaceContext = createContext<string | null>(null);

export function useReadSpace(): string | null {
  return useContext(ReadSpaceContext);
}
