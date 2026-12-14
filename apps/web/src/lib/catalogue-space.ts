// SPDX-License-Identifier: Apache-2.0

/** The catalogue names no space: the bulk target is the reader's explicit pick, never a default. */

import type { PackageType } from "@appstrate/core/validation";
import { maySetPackageActive, type SpaceGrant } from "./package-permissions";
import { spacesWhere } from "./space-lists";

interface ListedSpace extends SpaceGrant {
  id: string;
  shows_studio: boolean;
}

export function catalogueSpaces<S extends ListedSpace>(
  spaces: readonly S[] | undefined,
  type: PackageType,
): S[] {
  return spacesWhere(spaces, (_can, space) => maySetPackageActive(space, type, true));
}

export function catalogueBulkTarget(
  candidates: readonly { id: string }[],
  picked: string | null,
): string | null {
  if (picked && candidates.some((space) => space.id === picked)) return picked;
  return candidates.length === 1 ? (candidates[0]?.id ?? null) : null;
}

export function catalogueBulkPick(selection: ReadonlySet<string>, picked: string | null) {
  return selection.size === 0 ? null : picked;
}
