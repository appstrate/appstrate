// SPDX-License-Identifier: Apache-2.0

/**
 * A deed that acts in one space (an Actions menu entry, a page button). With a space selected it
 * acts there. In « Tous les espaces » the caller's own step asks which space, at click time.
 */

import type { MenuAction } from "../lib/menu-action";
import type { SpaceAct, useSpaceAction } from "../hooks/use-space-action";

export interface SpaceDeed {
  /** Whether the entry shows at all. */
  offered: boolean;
  /** The deed, its space asked at click time when several fit. */
  onSelect?: () => void;
  /** Shown, not available now (an act already in flight). */
  disabled?: boolean;
  /** Why it is not available. */
  reason?: string;
}

/** `useSpaceAction`'s verdict as a deed: `act` performed in the space the action enters. The caller renders `action.step`. */
export function deedOfAction(action: ReturnType<typeof useSpaceAction>, act: SpaceAct): SpaceDeed {
  return {
    offered: action.offered,
    disabled: !action.ready || action.pending,
    onSelect: () => action.run(act),
  };
}

/** A deed over `spaces` the caller's own dialog chooses among: `open` receives them when it is selected. */
export function spacesDeed<S>(
  spaces: readonly S[],
  open: (spaces: readonly S[]) => void,
): SpaceDeed {
  return { offered: spaces.length > 0, onSelect: () => open(spaces) };
}

/** The fields of a menu entry its deed decides. */
export function deedEntry(
  deed: SpaceDeed | undefined,
): Pick<MenuAction, "hidden" | "disabled" | "reason" | "onSelect"> {
  return {
    hidden: !deed?.offered,
    disabled: deed?.disabled,
    reason: deed?.reason,
    onSelect: deed?.onSelect,
  };
}
