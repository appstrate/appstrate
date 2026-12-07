// SPDX-License-Identifier: Apache-2.0

/**
 * The integrations an agent still needs before the space that just switched it on
 * can run it. Activation cascades to nothing, and the run gate checks integrations
 * in the launching space (they carry credentials), while skills travel with the agent.
 */

import type { LibraryPackageItem } from "../hooks/use-library";
import { runsIn } from "./catalogue-gates";

export interface MissingDependency {
  id: string;
  name: string;
  /** False when the caller may not switch it on: naming it is all we can do. */
  activatable: boolean;
}

export function missingIntegrations(
  declared: readonly { id: string }[],
  integrations: readonly LibraryPackageItem[],
  spaceId: string,
  mayActivate: (pkg: LibraryPackageItem) => boolean,
): MissingDependency[] {
  return declared.flatMap((entry) => {
    const row = integrations.find((candidate) => candidate.id === entry.id);
    // Not in the library = invisible to this caller: naming it would leak its existence.
    if (!row) return [];
    if (runsIn(row, spaceId)) return [];
    return [{ id: row.id, name: row.name || row.id, activatable: mayActivate(row) }];
  });
}
