// SPDX-License-Identifier: Apache-2.0

import { PackageActionsMenu } from "../package-detail/package-actions-menu";
import { menuSections } from "../package-detail/package-menu";
import { usePackageEntries } from "../package-detail/use-package-entries";

/**
 * The integration Studio page's Actions menu: « Voir le package » and « Copier l'identifiant », as
 * on the agent's and the skill's. The page's one deed in a space (add a connection, or switch the integration on) is its
 * header button; what the integration IS is acted on from its sheet.
 */
export function IntegrationActions({ packageId }: { packageId: string }) {
  return <PackageActionsMenu sections={menuSections(usePackageEntries(packageId))} />;
}
