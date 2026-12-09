// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { acquiresByConnectLogin } from "@appstrate/core/integration";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { CopyBlock } from "../copy-block";
import { SettingValue } from "../settings/setting-row";
import {
  useIntegrationClients,
  useIntegrationDetail,
  type IntegrationAuthStatus,
  type IntegrationManifestAuth,
} from "../../hooks/use-integrations";
import { defaultClient } from "../../lib/integration-clients";
import { setInEachSpace } from "../../lib/settings-section-href";
import { useOverviewMode } from "../../hooks/use-overview-mode";
import { usePermissions } from "../../hooks/use-permissions";
import { ClientsTable } from "./clients-table";

/**
 * The redirect URI an admin registers at the provider, once per auth: the default client's of the
 * working space, or of the organization in « Tous les espaces ».
 */
function AuthTechnicalSettings({
  packageId,
  authKey,
  overview,
}: {
  packageId: string;
  authKey: string;
  overview: boolean;
}) {
  const { t } = useTranslation("settings");
  const { data: list, isLoading: clientsLoading } = useIntegrationClients(
    overview ? "org" : "space",
    packageId,
    authKey,
  );
  const { data: detail } = useIntegrationDetail(packageId);
  // What connect will ACTUALLY send: `OAuth2Strategy.begin` prefers the default client's own
  // `redirect_uri` over the platform callback (`clientRedirectUri ?? redirectUri`).
  const redirectUri = defaultClient(list)?.redirect_uri || detail?.platform_redirect_uri;
  if (!clientsLoading && !redirectUri) return null;
  return (
    <section className="mt-8">
      <h4 className="mb-4 text-sm font-medium">{t("integration.presentation.technicalDetails")}</h4>
      {redirectUri && (
        <div className="mb-4 flex flex-col gap-2">
          <p className="text-muted-foreground text-sm">
            {t("integration.oauthClient.platformRedirectUri")}
          </p>
          {clientsLoading || !redirectUri ? (
            <Skeleton className="h-9 w-full" />
          ) : (
            <CopyBlock value={redirectUri} testId={`platform-redirect-uri-${authKey}`} />
          )}
        </div>
      )}
    </section>
  );
}

/**
 * Per-auth admin configuration: manifest pins, the OAuth clients table and the redirect URI to
 * register. In « Tous les espaces » the clients are the organization's: without
 * `org-integrations:configure`, one sentence says they are set in each space, and no space's list
 * is read.
 */
export function ConfigAuthBlock({
  packageId,
  status,
  authDecl,
}: {
  packageId: string;
  status: IntegrationAuthStatus;
  authDecl: IntegrationManifestAuth;
}) {
  const { t } = useTranslation("settings");
  const { on: overview } = useOverviewMode();
  const { can } = usePermissions();
  const isOAuth = status.type === "oauth2";
  const clientsPerSpace =
    isOAuth &&
    overview &&
    setInEachSpace("integration", "authentication", can("org-integrations:configure"));
  const authorizedUris = authDecl.authorized_uris ?? [];

  return (
    <section data-testid={`auth-config-${status.auth_key}`}>
      <p className="text-muted-foreground mb-5 text-sm">
        {t(
          isOAuth
            ? "integration.presentation.oauthDescription"
            : "integration.presentation.credentialsDescription",
        )}
      </p>
      {(status.resource || authorizedUris.length > 0) && (
        <dl className="mb-6">
          {status.resource && (
            <SettingValue label={t("integration.auth.resource")}>
              <CopyBlock value={status.resource} />
            </SettingValue>
          )}
          {authorizedUris.length > 0 && (
            <SettingValue label={t("integration.structure.addresses")}>
              <div className="flex flex-col gap-2">
                {authorizedUris.map((uri) => (
                  <CopyBlock key={uri} value={uri} />
                ))}
              </div>
            </SettingValue>
          )}
        </dl>
      )}
      {clientsPerSpace && (
        <p className="text-muted-foreground text-sm" data-testid="oauth-clients-per-space">
          {t("integration.config.clientsPerSpace")}
        </p>
      )}
      {isOAuth && !clientsPerSpace && (
        <ClientsTable
          packageId={packageId}
          authKey={status.auth_key}
          authDecl={authDecl}
          autoProvisioned={status.client_auto_provisioned}
          systemClients={status.system_clients}
        />
      )}
      {/* A token acquired by connect.login is never redirected: no redirect URI to register. */}
      {isOAuth && !clientsPerSpace && !acquiresByConnectLogin(authDecl) && (
        <AuthTechnicalSettings
          packageId={packageId}
          authKey={status.auth_key}
          overview={overview}
        />
      )}
    </section>
  );
}
