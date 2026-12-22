// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { IntegrationAuthStatus, IntegrationManifestView } from "../../hooks/use-integrations";
import { summarizeScopes } from "./scope-labels";

/** What names a grant: the scope labels, and each auth's default scopes. */
export interface GrantSource {
  manifest: IntegrationManifestView;
  auths: readonly Pick<IntegrationAuthStatus, "auth_key" | "scopes">[];
}

/** A grant in one line, its raw scopes on hover; nothing for an empty grant. */
export function ScopeSummaryText({
  integration,
  authKey,
  scopes,
}: {
  integration: GrantSource;
  authKey: string;
  scopes: string[];
}) {
  const { t } = useTranslation("settings");
  if (scopes.length === 0) return null;
  const defaults = integration.auths.find((auth) => auth.auth_key === authKey)?.scopes ?? [];
  return (
    <span title={scopes.join(" ")}>
      {summarizeScopes(integration.manifest, authKey, scopes, defaults) ??
        t("integration.connection.defaultPermissions")}
    </span>
  );
}
