// SPDX-License-Identifier: Apache-2.0

import { createContext, useContext } from "react";

/** Both provided by the shell's frame (`ShellFrameProvider`). */
export const PageCoveredContext = createContext(false);
export const SetPageCoveredContext = createContext<((covered: boolean) => void) | null>(null);

/** The page's side panel stands over all of it. */
export const usePageCovered = () => useContext(PageCoveredContext);
