// SPDX-License-Identifier: Apache-2.0

/**
 * The integration header's « Activer », the page's one place for it: with a space selected, while
 * the integration is off there, held back with the reason when the reader may not switch it on.
 * In « Tous les espaces » there is no « here »: switching it on in a space is the catalogue's
 * « Gérer l'activation… ».
 */

import { ActivateIntegrationButton } from "../activate-integration-button";
import { useOverviewMode } from "../../hooks/use-overview-mode";

export function IntegrationActivateButton({
  packageId,
  activeHere,
}: {
  packageId: string;
  /** Active in the working space. */
  activeHere: boolean;
}) {
  const { on } = useOverviewMode();
  if (on) return null;
  return <ActivateIntegrationButton packageId={packageId} variant="header" hidden={activeHere} />;
}
