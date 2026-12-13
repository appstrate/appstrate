// SPDX-License-Identifier: Apache-2.0

/**
 * The Account shell, layout of the Account table (`routes/account.tsx`, `/account/…`): what
 * concerns the person only (general, appearance, security, their connections in every
 * organization, devices), outside any organization. Its rail is about the person: « Retour » to
 * the last Work address of the last organization the reader worked in (else `/`), their tile and
 * name, then the account's sections. Its header is the shared `ShellHeader`.
 */
import { useStore } from "zustand";
import { useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { RailLayout } from "../components/rail-layout";
import { useViewer } from "../hooks/use-viewer";
import { isSectionListIndex, type SettingsScope } from "../lib/route-access";
import { RailGroups, SectionListPage, SettingsPane } from "../pages/settings/layout";
import {
  useRailReady,
  useSectionListIsPage,
  useSettingsAddress,
} from "../pages/settings/use-settings-shell";
import { activeSettingsItem } from "../pages/settings/navigation";
import { useSettingsSections } from "../pages/settings/use-settings-sections";
import { scopeMemoryStore } from "../stores/scope-memory-store";

const SCOPES = ["account"] as const satisfies readonly SettingsScope[];

export function AccountShell() {
  const { t } = useTranslation(["common", "settings"]);
  const viewer = useViewer();
  const { pathname } = useLocation();
  const returnTo = useStore(scopeMemoryStore, (s) =>
    s.lastOrgId ? (s.workReturn[s.lastOrgId] ?? "/") : "/",
  );
  const sections = useSettingsSections(SCOPES);
  const ready = useRailReady(SCOPES);
  const activeItem = activeSettingsItem(sections, pathname);
  const address = useSettingsAddress();
  // The account's index on a phone: the list of sections is the page (`SettingsIndexRedirect` stays put).
  const showsList = useSectionListIsPage() && isSectionListIndex(pathname);
  const listTitle = t("userMenu.account");
  const groups = (asList: boolean) => (
    <RailGroups
      scopes={SCOPES}
      sections={sections}
      activeItem={activeItem}
      ready={ready}
      asList={asList}
    />
  );

  return (
    <RailLayout
      // The rail is about the person, drawn as the account menu draws them.
      identity={{
        tile: { seed: viewer?.id ?? "", label: viewer?.name ?? "", icon: null, color: null },
        name: viewer?.name ?? "",
        round: true,
      }}
      returnTo={returnTo}
      rail={groups(false)}
      back={
        showsList
          ? { to: returnTo, label: t("btn.back") }
          : {
              to: address.index("account"),
              label: t("settings:unifiedSettings.backTo", { title: listTitle }),
            }
      }
    >
      {showsList ? (
        <SectionListPage title={listTitle}>{groups(true)}</SectionListPage>
      ) : (
        <SettingsPane scopes={SCOPES} sections={sections} ready={ready} />
      )}
    </RailLayout>
  );
}
