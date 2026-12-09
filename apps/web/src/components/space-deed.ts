// SPDX-License-Identifier: Apache-2.0

/**
 * A deed that acts in one space (an Actions menu entry, a page button). With a space selected it
 * acts there. In « Tous les espaces » it acts in the page's space (`usePageSpace`), under its own
 * label, and stays greyed until the reader has one. « Activer dans… » alone names its spaces:
 * `deedInSpaces`, one click naming the only space or the menu of them (`SpaceChoiceDropdown`).
 */

import type { TFunction } from "i18next";
import type { MenuAction, SpaceChoiceMenu } from "../lib/menu-action";
import { spaceLabel } from "../lib/space-label";
import type { PageSpace } from "../hooks/use-page-space";
import type { useSpaceAction } from "../hooks/use-space-action";

type ChoiceSpace = SpaceChoiceMenu["spaces"][number];

/** How a deed naming its spaces labels itself: `menu` (« X dans… ») and `one(space)` (« X dans {space} »). */
export interface SpaceDeedLabels {
  menu: string;
  one: (space: ChoiceSpace) => string;
}

/** The labels of `menuKey` (« X dans… ») and `oneKey` (« X dans {{space}} »), both in `common`. */
export function spaceDeedLabels(t: TFunction, menuKey: string, oneKey: string): SpaceDeedLabels {
  return {
    menu: t(menuKey, { ns: "common" }),
    one: (space) => t(oneKey, { ns: "common", space: spaceLabel(space, t) }),
  };
}

export interface SpaceDeed {
  /** Whether the entry shows at all. */
  offered: boolean;
  /** The deed, its space known (the working one, the page's, or the only one). */
  onSelect?: () => void;
  /** The spaces to choose among: the entry opens their menu instead of acting (« Activer dans… »). */
  inSpaces?: SpaceChoiceMenu;
  /** Replaces the entry's own label: it names its space, or asks it (« Activer dans… »). */
  label?: string;
  /** Shown, not available now (an act already in flight, no space chosen yet). */
  disabled?: boolean;
}

/** `useSpaceAction`'s verdict as a deed: `act` performed in the space the action enters. */
export function deedOfAction(
  action: ReturnType<typeof useSpaceAction>,
  act: () => void,
): SpaceDeed {
  return {
    offered: action.offered,
    disabled: !action.ready,
    onSelect: () => action.run(act),
  };
}

/**
 * A deed acting on a named space without entering it, among `spaces` (where it may act). With a
 * space selected the one `spaces` holds then; in the mode, the page's space when it is among them
 * (greyed otherwise, while some space fits).
 */
export function deedInPageSpace(
  page: PageSpace,
  spaces: readonly ChoiceSpace[],
  act: (spaceId: string) => void,
): SpaceDeed {
  if (!page.on) {
    const [only] = spaces;
    return only ? { offered: true, onSelect: () => act(only.id) } : { offered: false };
  }
  if (spaces.length === 0) return { offered: false };
  const target = spaces.find((space) => space.id === page.spaceId);
  return {
    offered: true,
    disabled: !target,
    onSelect: target ? () => act(target.id) : undefined,
  };
}

/**
 * A deed acting on a named space without entering it, among `spaces`, which it names: one click
 * naming the only space, or the menu of them with several.
 */
export function deedInSpaces(
  spaces: readonly ChoiceSpace[],
  labels: SpaceDeedLabels,
  act: (spaceId: string) => void,
): SpaceDeed {
  const [only] = spaces;
  if (!only) return { offered: false };
  if (spaces.length === 1) {
    return {
      offered: true,
      label: labels.one(only),
      onSelect: () => act(only.id),
    };
  }
  return {
    offered: true,
    label: labels.menu,
    inSpaces: { label: labels.menu, spaces, onPick: act },
  };
}

/** The fields of a menu entry its deed decides; `label` only when the deed names or asks its space. */
export function deedEntry(
  deed: SpaceDeed | undefined,
): Pick<MenuAction, "hidden" | "disabled" | "onSelect" | "inSpaces"> & { label?: string } {
  return {
    hidden: !deed?.offered,
    disabled: deed?.disabled,
    onSelect: deed?.onSelect,
    inSpaces: deed?.inSpaces,
    ...(deed?.label ? { label: deed.label } : {}),
  };
}
