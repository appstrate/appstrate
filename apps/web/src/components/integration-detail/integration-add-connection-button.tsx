// SPDX-License-Identifier: Apache-2.0

/**
 * The integration header's « Ajouter une connexion », its primary deed once the integration is
 * active in the working space. It owns the connect dialogs (`?connectScopes`), so a connection
 * request's invitation opens them from any tab.
 */

import { useTranslation } from "react-i18next";
import { AddIntegrationConnection } from "../integration-connect/add-integration-connection";
import { usePermissions } from "../../hooks/use-permissions";
import { useAuth } from "../../hooks/use-auth";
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
  const { user } = useAuth();
  const canConfigure = can("integrations:configure");
  const canConnect = can("integrations:connect");
  if (!canConfigure && !canConnect) return null;
  // The space's `block_user_connections` gate: the server answers 403
  // `connection_blocked_by_admin`, and `integrations:configure` is exempt.
  const blockedByAdmin = detail.block_user_connections && !canConfigure;
  return (
    <AddIntegrationConnection
      packageId={packageId}
      detail={detail}
      userId={user?.id}
      onConfigure={onConfigure}
      canConfigure={canConfigure}
      canConnect={canConnect}
      blockedReason={blockedByAdmin ? t("integration.auth.blockedByAdminHint") : undefined}
    />
  );
}
