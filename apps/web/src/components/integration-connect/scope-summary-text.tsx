// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { IntegrationManifestView } from "../../hooks/use-integrations";
import { summarizeScopes } from "./scope-labels";

/** A grant in one line, its raw scopes on hover; nothing for an empty grant. */
export function ScopeSummaryText({
  manifest,
  authKey,
  scopes,
}: {
  manifest: IntegrationManifestView;
  authKey: string;
  scopes: string[];
}) {
  const { t } = useTranslation("settings");
  if (scopes.length === 0) return null;
  return (
    <span title={scopes.join(" ")}>
      {summarizeScopes(manifest, authKey, scopes) ?? t("integration.connection.defaultPermissions")}
    </span>
  );
}
