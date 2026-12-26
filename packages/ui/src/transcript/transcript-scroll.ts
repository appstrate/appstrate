// SPDX-License-Identifier: Apache-2.0

import { createContext } from "react";

/**
 * The element that scrolls the `TranscriptBlocks` below, `null` until it is mounted. Its one child is
 * what it scrolls.
 */
export const TranscriptScrollContext = createContext<{ element: HTMLElement | null } | null>(null);
