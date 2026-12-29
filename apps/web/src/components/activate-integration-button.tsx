// SPDX-License-Identifier: Apache-2.0

import { PendingButton } from "@/components/app-ui/pending-button";
import { useTranslation } from "react-i18next";
import { PackagePlus } from "lucide-react";
import { TOOLBAR_PHONE_ICON, TOOLBAR_PHONE_LABEL } from "../lib/toolbar-button";
import { DisabledReasonTooltip } from "./disabled-reason-tooltip";
import { HeaderActionButton } from "./header-action-button";
import { usePackageActivation } from "../hooks/use-library";
import { ACTIVATION_REFUSAL_KEY } from "../lib/catalogue-gates";

/**
 * Switches a declared integration on in this space; dead, with the reason, for a caller the route
 * would refuse. Where its audience must be widened first (`usePackageActivation`), it leads to
 * the package sheet's « Accès » tab. `variant`: a row's outline button (`inline`), or the detail
 * header's filled one.
 */
export function ActivateIntegrationButton({
  packageId,
  variant = "inline",
  onActivated,
}: {
  packageId: string;
  variant?: "inline" | "header";
  /** Runs once the integration is switched on here. */
  onActivated?: () => void;
}) {
  const { t } = useTranslation(["agents", "common"]);
  const { mayActivate, refusal, loading, activate, pending } = usePackageActivation(packageId);
  const props = {
    pending: pending || loading,
    disabled: !mayActivate,
    onClick: () => activate({ onSuccess: onActivated }),
  };
  const label = t("detail.activate");
  return (
    <DisabledReasonTooltip
      reason={
        mayActivate || loading
          ? null
          : t(ACTIVATION_REFUSAL_KEY[refusal ?? "activate"], { ns: "common" })
      }
    >
      {variant === "header" ? (
        <HeaderActionButton
          primary
          className={TOOLBAR_PHONE_ICON}
          data-testid="detail-activate-btn"
          {...props}
        >
          {!props.pending && <PackagePlus />}
          <span className={TOOLBAR_PHONE_LABEL}>{label}</span>
        </HeaderActionButton>
      ) : (
        <PendingButton
          size="sm"
          variant="outline"
          data-testid={`integration-activate-${packageId}`}
          {...props}
        >
          {label}
        </PendingButton>
      )}
    </DisabledReasonTooltip>
  );
}
