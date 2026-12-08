// SPDX-License-Identifier: Apache-2.0

import { PendingButton } from "@/components/app-ui/pending-button";
import { useTranslation } from "react-i18next";
import { DisabledReasonTooltip } from "./disabled-reason-tooltip";
import { HeaderActionButton } from "./header-action-button";
import {
  usePackageActivationFlow,
  type PackageActivationFlow,
} from "./package-audience/use-package-activation-flow";
import { ACTIVATION_REFUSAL_KEY } from "../lib/catalogue-gates";

/**
 * Switches a declared integration on in this space; dead, with the reason, for a caller the route
 * would refuse, and an organization owner or admin is asked the integration's audience first where
 * `usePackageActivationFlow` says so. `variant`: a row's outline button (`inline`), or the detail
 * header's filled one. The « Accès » dialog it opens is owned here: a host that stops showing the
 * button once the integration runs passes `hidden` instead of unmounting it, so the dialog
 * outlives the switch (its `onActivated` and a partial-save refusal need it).
 */
export function ActivateIntegrationButton({
  packageId,
  variant = "inline",
  onActivated,
  enabled,
  hidden = false,
}: {
  packageId: string;
  variant?: "inline" | "header";
  /** Runs once the integration is switched on. */
  onActivated?: () => void;
  /** `false` reads only the cache (see `usePackageActivation`). */
  enabled?: boolean;
  /** Draws no button; the dialog it opened stays mounted. */
  hidden?: boolean;
}) {
  const flow = usePackageActivationFlow(packageId, { enabled });
  return (
    <>
      {!hidden && (
        <ActivateButton
          flow={flow}
          packageId={packageId}
          variant={variant}
          onActivated={onActivated}
        />
      )}
      {flow.dialog}
    </>
  );
}

/**
 * The button alone, for a host that owns the flow (and renders its `dialog`) above a subtree that
 * comes and goes.
 */
export function ActivateButton({
  flow,
  packageId,
  variant = "inline",
  onActivated,
}: {
  flow: PackageActivationFlow;
  packageId: string;
  variant?: "inline" | "header";
  onActivated?: () => void;
}) {
  const { t } = useTranslation(["agents", "common"]);
  const { mayActivate, refusal, loading, activate, pending } = flow;
  const props = {
    pending: pending || loading,
    disabled: !mayActivate,
    onClick: () => activate({ onSuccess: onActivated }),
    children: t("detail.activate"),
  };
  return (
    <DisabledReasonTooltip
      reason={
        mayActivate || loading
          ? null
          : t(ACTIVATION_REFUSAL_KEY[refusal ?? "activate"], { ns: "common" })
      }
    >
      {variant === "header" ? (
        <HeaderActionButton primary data-testid="detail-activate-btn" {...props} />
      ) : (
        <PendingButton
          size="sm"
          variant="outline"
          data-testid={`integration-activate-${packageId}`}
          {...props}
        />
      )}
    </DisabledReasonTooltip>
  );
}
