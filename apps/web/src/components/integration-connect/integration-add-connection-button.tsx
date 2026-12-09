// SPDX-License-Identifier: Apache-2.0

/**
 * « Ajouter une connexion » for the caller: what they may do (`integrations:connect` /
 * `integrations:configure`) and whether the block of the space or of the organization binds them
 * (`user_connections_blocked`, the server's verdict), read once for every place that offers it (the integration header, the
 * integration wizard). In the header it owns the connect dialogs (`?connectScopes`), so a
 * connection request's invitation opens them from any tab.
 */

import { useTranslation } from "react-i18next";
import { AddIntegrationConnection } from "./add-integration-connection";
import { usePermissions } from "../../hooks/use-permissions";
import type { IntegrationDetailWire } from "../../hooks/use-integrations";

export function IntegrationAddConnectionButton({
  packageId,
  detail,
  onConfigure,
}: {
  packageId: string;
  /** The working space's detail, where the connection is made. */
  detail: IntegrationDetailWire;
  onConfigure: (authKey?: string) => void;
}) {
  const { t } = useTranslation("settings");
  const { can } = usePermissions();
  const canConfigure = can("integrations:configure");
  const canConnect = can("integrations:connect");
  if (!canConfigure && !canConnect) return null;
  return (
    <AddIntegrationConnection
      packageId={packageId}
      detail={detail}
      onConfigure={onConfigure}
      canConfigure={canConfigure}
      canConnect={canConnect}
      // A connect would answer 403 `connection_blocked_by_admin`.
      blockedReason={
        detail.user_connections_blocked ? t("integration.auth.blockedByAdminHint") : undefined
      }
    />
  );
}
