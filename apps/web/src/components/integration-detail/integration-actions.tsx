// SPDX-License-Identifier: Apache-2.0

import { PackageActionsMenu } from "../package-detail/package-actions-menu";
import { menuSections } from "../package-detail/package-menu";
import { useViewPackageEntry } from "../package-detail/use-view-package-entry";

/**
 * The integration Studio page's Actions menu: « Voir le package », as on the agent's and the
 * skill's. The page's one deed in a space (add a connection, or switch the integration on) is its
 * header button; what the integration IS is acted on from its sheet.
 */
export function IntegrationActions({ packageId }: { packageId: string }) {
  const viewPackage = useViewPackageEntry(packageId);
  return <PackageActionsMenu sections={menuSections([viewPackage])} inPageSpace={false} />;
}
