// SPDX-License-Identifier: Apache-2.0

/**
 * A deed that acts in one space (an Actions menu entry, a page button). With a space selected it
 * acts there. In « Tous les espaces » it acts in the page's space (`usePageSpace`), greyed with its
 * reason until the reader has one.
 */

import type { MenuAction, SpaceChoiceMenu } from "../lib/menu-action";
import { usePageSpace } from "../hooks/use-page-space";
import { usePageSpaceReason } from "../hooks/use-role-refusal";
import type { SpaceAct, useSpaceAction } from "../hooks/use-space-action";

type ChoiceSpace = SpaceChoiceMenu["spaces"][number];

export interface SpaceDeed {
  /** Whether the entry shows at all. */
  offered: boolean;
  /** The deed, its space known (the working one, the page's, or the only one). */
  onSelect?: () => void;
  /** The spaces to choose among: the entry opens their menu instead of acting. */
  inSpaces?: SpaceChoiceMenu;
  /** Across spaces, replaces the entry's own label: it names its space, or asks it. */
  label?: string;
  /** Shown, not available now (an act already in flight, no space chosen yet). */
  disabled?: boolean;
  /** Why it is not available in the page's space. */
  reason?: string;
}

/** `useSpaceAction`'s verdict as a deed: `act` performed in the space the action enters. */
export function deedOfAction(action: ReturnType<typeof useSpaceAction>, act: SpaceAct): SpaceDeed {
  return {
    offered: action.offered,
    disabled: !action.ready,
    reason: action.reason,
    onSelect: () => action.run(act),
  };
}

/**
 * A deed acting on a named space without entering it, among `spaces`: the page's, across spaces.
 * `permissions`, all of which `spaces` were drawn on: a page's space lacking one, and holding the
 * deed's object when `among` (the spaces holding it) is given, is refused by the role, and its
 * reason names the first missing; any other cause keeps « Indisponible dans … ».
 */
export function usePageSpaceDeed(
  spaces: readonly ChoiceSpace[],
  act: (spaceId: string) => void,
  permissions: readonly string[],
  among?: readonly string[],
): SpaceDeed {
  const page = usePageSpace();
  const target = spaces.find((space) => space.id === page.spaceId);
  const permission = permissions.find((needed) => !page.space?.permissions.includes(needed));
  const reason = usePageSpaceReason(
    page,
    page.spanning && spaces.length > 0 && !target,
    permission ? { permission } : undefined,
    among,
  );
  if (!page.spanning) {
    const [only] = spaces;
    return only ? { offered: true, onSelect: () => act(only.id) } : { offered: false };
  }
  if (spaces.length === 0) return { offered: false };
  return {
    offered: true,
    disabled: !target,
    reason,
    onSelect: target ? () => act(target.id) : undefined,
  };
}

/** The fields of a menu entry its deed decides; `label` only when the deed names or asks its space. */
export function deedEntry(deed: SpaceDeed | undefined): Pick<
  MenuAction,
  "hidden" | "disabled" | "reason" | "onSelect" | "inSpaces"
> & {
  label?: string;
} {
  return {
    hidden: !deed?.offered,
    disabled: deed?.disabled,
    reason: deed?.reason,
    onSelect: deed?.onSelect,
    inSpaces: deed?.inSpaces,
    ...(deed?.label ? { label: deed.label } : {}),
  };
}
