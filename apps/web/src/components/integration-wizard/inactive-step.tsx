// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { spacePackagePermission } from "@appstrate/core/permissions";
import { PendingButton } from "@/components/app-ui/pending-button";
import { TextSkeleton } from "../loading-skeletons";
import { RoleLimitNotice } from "../role-limit-notice";
import type { PackageActivationFlow } from "../package-audience/use-package-activation-flow";
import { ACTIVATION_REFUSAL_KEY } from "../../lib/catalogue-gates";
import { WizardSection } from "./wizard-section";

/** What switching an integration on in a space asks of the role there. */
const INTEGRATION_ACTIVATE = [spacePackagePermission("integration", "activate")];

/**
 * Switched off in this space: no call reaches it, so nothing past this step can be done here.
 * The server's verdict says why it cannot be switched on: the role only when it names the
 * activation grant (a personal space's owner needs none, and a package not placed here is
 * refused first); while that verdict loads, a line stands in for it.
 */
export function InactiveStep({ flow, name }: { flow: PackageActivationFlow; name: string }) {
  const { t } = useTranslation("agents");
  // The integration page's own activation: offered only where the route would accept it.
  const { mayActivate, activate, pending, loading, refusal } = flow;
  return (
    <WizardSection
      title={t("integrationWizard.inactive.title")}
      description={t("integrationWizard.inactive.description", { name })}
    >
      {mayActivate ? (
        <div>
          <PendingButton
            type="button"
            onClick={() => activate()}
            pending={pending}
            data-testid="integration-wizard-activate"
          >
            {t("integrationWizard.inactive.activate")}
          </PendingButton>
        </div>
      ) : loading ? (
        <TextSkeleton lines={1} />
      ) : refusal === "activate" ? (
        <RoleLimitNotice
          refusal={{
            refusal: "agents:integrationWizard.inactive.noPermission",
            needs: INTEGRATION_ACTIVATE,
          }}
        />
      ) : (
        <RoleLimitNotice>
          {refusal
            ? t(ACTIVATION_REFUSAL_KEY[refusal], { ns: "common" })
            : t("integrationWizard.inactive.cannotActivate")}
        </RoleLimitNotice>
      )}
    </WizardSection>
  );
}
