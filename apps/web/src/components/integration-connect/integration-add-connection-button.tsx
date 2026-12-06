// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  AddIntegrationConnection,
  AddIntegrationConnectionScope,
  type AddAppearance,
} from "./add-integration-connection";
import { usePermissions } from "../../hooks/use-permissions";
import type { IntegrationDetailWire } from "../../hooks/use-integrations";

/**
 * « Ajouter une connexion » for the caller: what they may do (`integrations:connect` /
 * `integrations:configure`) and the space's `block_user_connections` gate, read once for every
 * place that offers it (the integration page, the integration wizard). The scope owns the connect
 * dialogs (`?connectScopes`), so a connection request's invitation opens them from any tab, and
 * every `IntegrationAddConnectionButton` inside it (the header's, the empty connections list's)
 * starts the same flow. Not `enabled` (the integration is not active in the working space), it
 * offers nothing.
 */
export function IntegrationConnectScope({
  packageId,
  detail,
  onConfigure,
  enabled = true,
  children,
}: {
  packageId: string;
  /** The working space's detail, where the connection is made. */
  detail: IntegrationDetailWire;
  onConfigure: (authKey?: string) => void;
  enabled?: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation("settings");
  const { can } = usePermissions();
  const canConfigure = can("integrations:configure");
  const canConnect = can("integrations:connect");
  // The space's `block_user_connections` gate: the server answers 403
  // `connection_blocked_by_admin`, and `integrations:configure` is exempt.
  const blockedByAdmin = detail.block_user_connections && !canConfigure;
  return (
    <AddIntegrationConnectionScope
      enabled={enabled && (canConfigure || canConnect)}
      packageId={packageId}
      detail={detail}
      onConfigure={onConfigure}
      canConfigure={canConfigure}
      canConnect={canConnect}
      blockedReason={blockedByAdmin ? t("integration.auth.blockedByAdminHint") : undefined}
    >
      {children}
    </AddIntegrationConnectionScope>
  );
}

/** The add action of the enclosing `IntegrationConnectScope`, in the header's look or the empty list's. */
export function IntegrationAddConnectionButton({
  appearance = "header",
}: {
  appearance?: AddAppearance;
}) {
  return <AddIntegrationConnection appearance={appearance} />;
}
