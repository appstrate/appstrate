// SPDX-License-Identifier: Apache-2.0

/**
 * The integration header's « Activer », the page's one place for it. With a space selected it
 * shows while the integration is off there, held back with the reason when the reader may not
 * switch it on. In « Tous les espaces » it shows while some space is left where the reader may
 * switch it on, and opens « Accès » (`?access=`, mounted by the page's Actions menu),
 * which decides every space at once.
 */

import { useTranslation } from "react-i18next";
import { HeaderActionButton } from "../header-action-button";
import { ActivateIntegrationButton } from "../activate-integration-button";
import { ACCESS_PARAM } from "../package-audience/audience-dialog";
import { usePackageAcrossSpaces } from "../../hooks/use-library";
import { useOverviewMode } from "../../hooks/use-overview-mode";
import { useUrlModal } from "../../hooks/use-url-modal";

export function IntegrationActivateButton({
  packageId,
  activeHere,
}: {
  packageId: string;
  /** Active in the working space. */
  activeHere: boolean;
}) {
  const { on } = useOverviewMode();
  // Stays mounted once it runs here: the « Accès » dialog the button opened outlives the button.
  return on ? (
    <ActivateAcross packageId={packageId} />
  ) : (
    <ActivateIntegrationButton packageId={packageId} variant="header" hidden={activeHere} />
  );
}

function ActivateAcross({ packageId }: { packageId: string }) {
  const { t } = useTranslation("common");
  const { activatable } = usePackageAcrossSpaces(packageId);
  const access = useUrlModal(ACCESS_PARAM);
  if (!activatable) return null;
  return (
    <HeaderActionButton
      primary
      onClick={() => access.open(packageId)}
      data-testid="detail-activate-btn"
    >
      {t("spaceChoice.activate")}
    </HeaderActionButton>
  );
}
