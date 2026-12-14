// SPDX-License-Identifier: Apache-2.0

/**
 * The Account shell (`/account/…`). Its rail: « Retour » to the last Work address of the last
 * organization the reader worked in (else `/`), the person's tile and name, the sections.
 */
import { useStore } from "zustand";
import { useLocation } from "react-router";
import { useTranslation } from "react-i18next";
import { RailLayout } from "../components/rail-layout";
import { useViewer } from "../hooks/use-viewer";
import { useRouteHandle } from "../hooks/use-route-handle";
import type { SettingsScope } from "../lib/route-access";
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
  const { sectionList } = useRouteHandle();
  // The account's index on a phone: the list of sections is the page (`SettingsIndexRedirect` stays put).
  const showsList = useSectionListIsPage() && sectionList;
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
