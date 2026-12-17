// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { ReadSpaceContext } from "./read-space-context";

/** Names the space every read below reads in (`read-space-context.ts`). */
export function ReadSpaceProvider({
  spaceId,
  children,
}: {
  spaceId: string | null;
  children: ReactNode;
}) {
  return <ReadSpaceContext.Provider value={spaceId}>{children}</ReadSpaceContext.Provider>;
}
