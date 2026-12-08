// SPDX-License-Identifier: Apache-2.0

import { useSpaces } from "../../hooks/use-spaces";
import { libraryRow, useCatalogueLibrary } from "../../hooks/use-library";
import { useReachSpaceTargets } from "../../hooks/use-reach-space-targets";

/**
 * The integration's home as the dialog draws it: a team row, a personal row, or neither. `unseen`:
 * an organization integration whose home the reader cannot see, which the description names.
 */
export function useIntegrationHome(packageId: string) {
  const { data: listing } = useSpaces();
  const integration = libraryRow(useCatalogueLibrary().data, packageId);
  const { targets, isLoading } = useReachSpaceTargets({ teamOnly: true });
  // A platform integration has no home, hence no owner: its clients serve their access alone.
  const noHome = integration?.source === "system";
  const home = integration?.home_space_id ?? null;
  const team = targets.find((space) => space.id === home);
  const listed = listing?.find((space) => space.id === home);
  const personal = listed?.personal ? listed : undefined;
  return {
    home,
    noHome,
    team,
    personal,
    unseen: !!integration && !noHome && !team && !personal,
    targets,
    isLoading,
  };
}

export type IntegrationHome = ReturnType<typeof useIntegrationHome>;
