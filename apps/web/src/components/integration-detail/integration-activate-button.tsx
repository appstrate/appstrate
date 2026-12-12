// SPDX-License-Identifier: Apache-2.0

/**
 * The integration header's « Activer », the page's one place for it: with a space selected, while
 * the integration is off there, held back with the reason when the reader may not switch it on.
 * In « Tous les espaces » there is no « here »: switching it on in a space is the catalogue's
 * « Gérer l'accès… ».
 */

import { ActivateIntegrationButton } from "../activate-integration-button";
import { useSpansSpaces } from "../../hooks/use-spans-spaces";

export function IntegrationActivateButton({
  packageId,
  activeHere,
}: {
  packageId: string;
  /** Active in the working space. */
  activeHere: boolean;
}) {
  const spanning = useSpansSpaces();
  if (spanning) return null;
  return <ActivateIntegrationButton packageId={packageId} variant="header" hidden={activeHere} />;
}
