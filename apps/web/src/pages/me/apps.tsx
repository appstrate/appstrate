// SPDX-License-Identifier: Apache-2.0

/**
 * « Connecter une application » in « Moi ici »: how to connect a client (MCP) to this organization, the ones the
 * reader authorized here, and, for a holder of `access-grants:read`, those of every member.
 * Connecting is not administration: what the client may do is decided by the user's own permissions,
 * server-side.
 */

import { useTranslation } from "react-i18next";
import { Building } from "lucide-react";
import { McpClientConnect } from "../../components/org-settings/mcp-client-connect";
import { OrgAccessGrantsSection } from "../../components/org-settings/org-access-grants-section";
import { OwnOrgAccessGrantsSection } from "../../components/org-settings/own-org-access-grants-section";
import { EmptyState } from "../../components/page-states";
import { SettingsGroup } from "../../components/settings/setting-row";
import { useAppConfig } from "../../hooks/use-app-config";
import { useOrg } from "../../hooks/use-org";
import { usePermissions } from "../../hooks/use-permissions";

export function MeAppsPage() {
  const { t } = useTranslation("settings");
  const { currentOrg } = useOrg();
  const { can } = usePermissions();
  const { features } = useAppConfig();

  if (!currentOrg) {
    return <EmptyState message={t("orgSettings.noOrg")} icon={Building} />;
  }

  // The grant lists are served by the oidc module, the endpoint a client connects to by the mcp
  // module; the route exists only while one of them is loaded (`anyFeature`).
  const listsGrants = !!features.oidc;

  return (
    <>
      {features.mcp && (
        <SettingsGroup title={t("orgSettings.mcpTitle")}>
          <div className="pb-8">
            <p className="text-muted-foreground mb-4 text-sm">{t("orgSettings.mcpDesc")}</p>
            <McpClientConnect orgId={currentOrg.id} orgSlug={currentOrg.slug} />
          </div>
        </SettingsGroup>
      )}
      {listsGrants && <OwnOrgAccessGrantsSection orgId={currentOrg.id} />}
      {listsGrants && can("access-grants:read") && <OrgAccessGrantsSection />}
    </>
  );
}
