// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { AddConnectionAction } from "../integration-connect/add-integration-connection";
import { useIntegrationAddConnection } from "../integration-connect/use-integration-add-connection";
import { connectableAuthKeys } from "../integration-connect/connectable-auth-keys";
import { Button } from "@appstrate/ui/components/button";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { MyAccessLink, RoleLimitNotice } from "../role-limit-notice";
import {
  connectBlocker,
  offersWithoutAccount,
  type ConnectBlocker,
} from "../../lib/integration-wizard";
import { usePermissions } from "../../hooks/use-permissions";
import { useRoleRefusal } from "../../hooks/use-role-refusal";
import { blamesRole, INTEGRATIONS_CONNECT, roleRefusalText } from "../../lib/role-refusal";
import type { IntegrationDetailWire } from "../../hooks/use-integrations";
import { packageRest } from "../../lib/addresses";
import { integrationConfigurationHref } from "../../lib/settings-section-href";
import { WizardSection } from "./wizard-section";
import { useStudioPath, useCurrentSpaceId } from "../../hooks/use-scope";

const BLOCKER_KEY: Record<Exclude<ConnectBlocker, "none">, string> = {
  reconnect: "agents:integrationWizard.connect.blocker.reconnect",
  reconnectImposed: "agents:integrationWizard.connect.blocker.reconnectImposed",
  notPermitted: "agents:integrationWizard.connect.blocker.notPermitted",
  notPermittedImposed: "agents:integrationWizard.connect.blocker.notPermittedImposed",
  defaultUnavailable: "agents:integrationWizard.connect.blocker.defaultUnavailable",
  unusable: "agents:integrationWizard.connect.blocker.unusable",
  unusableImposed: "agents:integrationWizard.connect.blocker.unusableImposed",
  proxyClosed: "agents:integrationWizard.connect.blocker.proxyClosed",
};

/**
 * The blockers that are the role's in this space: the permissions any of which lifts them
 * (`credential-proxy:call` implies `credential-proxy:call-own`), and what is said when the role is
 * not blamed (unknown, or holding one of them).
 */
const ROLE_BLOCKERS: Partial<
  Record<ConnectBlocker, { needs: readonly string[]; generic: string }>
> = {
  notPermitted: {
    needs: ["credential-proxy:call-own", "credential-proxy:call"],
    generic: "agents:integrationWizard.connect.blocker.notPermittedGeneric",
  },
  notPermittedImposed: {
    needs: ["credential-proxy:call"],
    generic: "agents:integrationWizard.connect.blocker.notPermittedImposedGeneric",
  },
};

/**
 * Connecting an account, through the integration's own connect flow, or the blocker the space's
 * governance puts in the way (`proxy_connection`). The page moves on by itself once the verdict
 * lets a call through; an optional connection also offers to continue without an account.
 */
export function ConnectStep({
  packageId,
  detail,
  onContinueWithoutAccount,
}: {
  packageId: string;
  detail: IntegrationDetailWire;
  /** Offered while the connection is optional: the step moves on with no account. */
  onContinueWithoutAccount: () => void;
}) {
  const { t } = useTranslation("agents");
  const navigate = useNavigate();
  const studio = useStudioPath();
  const { can } = usePermissions();
  const canConnect = can("integrations:connect");
  const canConfigure = can("integrations:configure");
  const clientMissing = connectableAuthKeys(detail.manifest, detail.auths).size === 0;
  const { blocker, offerConnect } = connectBlocker(detail.proxy_connection);
  const roleBlocker = ROLE_BLOCKERS[blocker];
  const blockerFacts = useRoleRefusal(useCurrentSpaceId(), roleBlocker?.needs ?? [], !!roleBlocker);
  const blockerBlamesRole = !!roleBlocker && blamesRole(blockerFacts);
  const addConnection = useIntegrationAddConnection({
    packageId,
    detail,
    enabled: offerConnect,
    onConfigure: () =>
      navigate(
        integrationConfigurationHref(
          studio(packageRest("integration", packageId)),
          "authentication",
        ),
      ),
  });
  return (
    <WizardSection
      title={t("integrationWizard.connect.title")}
      description={t("integrationWizard.connect.description")}
    >
      {blocker !== "none" && (
        <Alert
          variant="warning"
          data-testid="integration-wizard-connect-blocker"
          action={blockerBlamesRole && <MyAccessLink spaceId={blockerFacts.spaceId} />}
        >
          <AlertDescription>
            {blockerBlamesRole
              ? roleRefusalText(t, BLOCKER_KEY[blocker], blockerFacts)
              : t(roleBlocker?.generic ?? BLOCKER_KEY[blocker])}
          </AlertDescription>
        </Alert>
      )}
      {!offerConnect ? null : !canConnect ? (
        <RoleLimitNotice
          refusal={{
            refusal: "agents:integrationWizard.connect.noPermission",
            needs: INTEGRATIONS_CONNECT,
            then: "agents:integrationWizard.connect.someoneElse",
          }}
        >
          {t("integrationWizard.connect.noPermissionGeneric")}
        </RoleLimitNotice>
      ) : clientMissing && !canConfigure ? (
        <RoleLimitNotice>{t("integrationWizard.connect.clientMissing")}</RoleLimitNotice>
      ) : null}
      <AddConnectionAction flow={addConnection.flow} appearance="header" />
      {addConnection.dialogs}
      {offersWithoutAccount(detail.proxy_connection.status, detail.manifest) && (
        <div className="flex flex-col items-start gap-2">
          <p className="text-muted-foreground text-sm">
            {t("integrationWizard.connect.optionalHint")}
          </p>
          <Button
            type="button"
            variant="outline"
            onClick={onContinueWithoutAccount}
            data-testid="integration-wizard-continue-without-account"
          >
            {t("integrationWizard.connect.withoutAccount")}
          </Button>
        </div>
      )}
      <p role="status" aria-live="polite" className="text-muted-foreground text-sm">
        {t("integrationWizard.connect.waiting")}
      </p>
    </WizardSection>
  );
}
