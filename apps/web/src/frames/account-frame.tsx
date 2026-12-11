// SPDX-License-Identifier: Apache-2.0

/**
 * The Account frame: a full page of its own around what concerns the person only (general,
 * appearance, security, their connections in every organization, applications), outside any
 * organization. « Retour » leads back to the last Work
 * address of the last organization the reader worked in, else to `/`.
 */
import { useStore } from "zustand";
import { useTranslation } from "react-i18next";
import { SettingsFrame } from "../pages/settings/layout";
import { useViewer } from "../hooks/use-viewer";
import { scopeMemoryStore } from "../stores/scope-memory-store";
import type { SettingsScope } from "../lib/route-access";

const SCOPES = ["account"] as const satisfies readonly SettingsScope[];

export function AccountFrame() {
  const { t } = useTranslation("common");
  const viewer = useViewer();
  const returnTo = useStore(scopeMemoryStore, (s) =>
    s.lastOrgId ? (s.workReturn[s.lastOrgId] ?? "/") : "/",
  );
  return (
    <SettingsFrame
      scopes={SCOPES}
      // The rail is about the person, drawn as the account menu draws them.
      identity={{
        tile: { seed: viewer?.id ?? "", label: viewer?.name ?? "", icon: null, color: null },
        name: viewer?.name ?? "",
        round: true,
      }}
      listTitle={t("userMenu.preferences")}
      returnTo={returnTo}
      wide={false}
    />
  );
}

export { AccountFrameSkeleton } from "../components/loading-skeletons";
