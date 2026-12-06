// SPDX-License-Identifier: Apache-2.0

/**
 * The integration header's « Activer », the page's one place for it. With a space selected it
 * shows while the integration is off there, held back with the reason when the reader may not
 * switch it on. In « Tous les espaces » it shows while some space is left where the reader may
 * switch it on, and opens « Qui peut utiliser » (`?share=`, mounted by the page's Actions menu),
 * which decides every space at once.
 */

import { useTranslation } from "react-i18next";
import { HeaderActionButton } from "../header-action-button";
import { ActivateIntegrationButton } from "../activate-integration-button";
import { SHARE_PARAM } from "../package-audience/audience-dialog";
import { usePackagePlacement } from "../../hooks/use-library";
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
  return on ? (
    <ActivateAcross packageId={packageId} />
  ) : activeHere ? null : (
    <ActivateIntegrationButton packageId={packageId} variant="header" />
  );
}

function ActivateAcross({ packageId }: { packageId: string }) {
  const { t } = useTranslation("common");
  const { activatable } = usePackagePlacement(packageId, { spanning: true });
  const share = useUrlModal(SHARE_PARAM);
  if (!activatable) return null;
  return (
    <HeaderActionButton
      primary
      onClick={() => share.open(packageId)}
      data-testid="detail-activate-btn"
    >
      {t("spaceChoice.activate")}
    </HeaderActionButton>
  );
}
