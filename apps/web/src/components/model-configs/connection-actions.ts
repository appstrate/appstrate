// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import { FlaskConical, KeyRound, Pencil, RefreshCw, Trash2 } from "lucide-react";
import type { ModelProviderCredentialInfo } from "../../hooks/use-model-provider-credentials";
import type { MenuAction } from "../../lib/menu-action";
import type { ConnectionDeeds } from "./model-config-row";

/**
 * A connection's menu, each entry where its `allowed_actions` hold it. `onRename` and `onTest`
 * left out drop their entry.
 */
export function connectionActions(
  t: TFunction,
  credential: ModelProviderCredentialInfo,
  deeds: Pick<ConnectionDeeds, "onReplace" | "onDelete"> & {
    onRename?: () => void;
    onTest?: () => void;
  },
): MenuAction[] {
  const allowed = new Set(credential.allowed_actions);
  const subscription = credential.authMode === "oauth2";
  return [
    {
      id: "rename",
      icon: Pencil,
      label: t("btn.rename", { ns: "common" }),
      onSelect: deeds.onRename,
      hidden: !deeds.onRename || !allowed.has("edit"),
    },
    {
      id: "replace",
      icon: subscription ? RefreshCw : KeyRound,
      label: t(subscription ? "modelConfigs.connect.reconnect" : "credentials.edit", {
        ns: "settings",
      }),
      onSelect: () => deeds.onReplace(credential),
      hidden: !allowed.has(subscription ? "reconnect" : "edit"),
    },
    {
      id: "test",
      icon: FlaskConical,
      label: t("credentials.test", { ns: "settings" }),
      onSelect: deeds.onTest,
      hidden: !deeds.onTest || !allowed.has("test"),
    },
    {
      id: "delete",
      icon: Trash2,
      label: t("btn.delete", { ns: "common" }),
      onSelect: () => deeds.onDelete(credential),
      destructive: true,
      hidden: !allowed.has("delete"),
    },
  ];
}
