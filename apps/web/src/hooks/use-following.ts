// SPDX-License-Identifier: Apache-2.0

import { useSyncExternalStore } from "react";
import type { ThreadScroll } from "../lib/thread-scroll";

/** Whether `scroll` follows its end. */
export const useFollowing = (scroll: ThreadScroll): boolean =>
  useSyncExternalStore(scroll.subscribe, scroll.isFollowing, scroll.isFollowing);
