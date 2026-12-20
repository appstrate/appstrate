// SPDX-License-Identifier: Apache-2.0

/**
 * An integration's Définition on its sheet: what it IS for every space, edited in place by whoever
 * writes its draft (identity, source, auth methods), else read (`functioning`). Its tools are the
 * sheet's « Outils » tab; what is set in a space (authentication, access) is its Studio page's
 * Configuration.
 */

import { lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";
import { IdCard, KeyRound, Plug, Server } from "lucide-react";
import type { OrgPackageItemDetail } from "@appstrate/shared-types";
import type { IntegrationDefinitionSection } from "../../pages/package-editor";
import type { useIntegrationDetail } from "../../hooks/use-integrations";
import type { Versioned } from "../../hooks/use-packages";
import { usePermissions } from "../../hooks/use-permissions";
import { manifestServerRead } from "../../lib/integration-tool-snapshot";
import { resolveIntegrationDefinitionSection } from "../../lib/integration-settings-sections";
import {
  INTEGRATION_DEFINITION_SECTIONS,
  SECTION_PARAM,
  type IntegrationDefinitionRailSection,
} from "../../lib/settings-section-href";
import { EditorPanelSkeleton } from "../loading-skeletons";
import { SettingsHeading } from "../settings/settings-heading";
import type { SectionRailItem } from "../settings/section-rail";
import { SettingsRailView, type SettingsRailGroup } from "../settings/settings-rail-view";
import { IntegrationFunctioning } from "../package-detail/integration-structure";

const IntegrationDefinitionEditor = lazy(() =>
  import("../../pages/package-editor").then((module) => ({
    default: module.IntegrationDefinitionEditor,
  })),
);

/** Rail id → editor section. */
const DEFINITION_RAIL: readonly [IntegrationDefinitionRailSection, IntegrationDefinitionSection][] =
  [
    ["identity", "general"],
    ["source", "source"],
    ["auth-methods", "auths"],
  ];

/** The tab the rail lives in on the sheet. */
const DEFINITION_TAB = "definition";

export function IntegrationDefinitionRail({
  detail,
  definition,
}: {
  detail: NonNullable<ReturnType<typeof useIntegrationDetail>["data"]>;
  /**
   * The package draft, present when the reader may change the definition (`home_writable`): its
   * sections are then edited here. Absent, the definition stays a read.
   */
  definition?: Versioned<OrgPackageItemDetail>;
}) {
  const { t } = useTranslation(["settings", "agents"]);
  const { can } = usePermissions();
  // The identity read calls the server of the DRAFT, published or not: the copy this editor writes.
  const serverRead = manifestServerRead(
    definition?.manifest ?? detail.manifest,
    detail,
    can("credential-proxy:call-own"),
  );
  const resolve = (requested: string | null): IntegrationDefinitionRailSection =>
    resolveIntegrationDefinitionSection(requested, { hasDefinition: !!definition });
  const item = (
    id: IntegrationDefinitionRailSection,
    icon: SectionRailItem["icon"],
    label: string,
  ): SettingsRailGroup<IntegrationDefinitionRailSection>["items"][number] => ({ id, icon, label });
  const groups = [
    {
      title: t("detail.settings.definitionGroup", { ns: "agents" }),
      items: [
        ...(definition
          ? [
              item("identity", IdCard, t("editor.tabGeneral", { ns: "agents" })),
              item("source", Server, t("integrationEditor.tabSource", { ns: "agents" })),
              item(
                "auth-methods",
                KeyRound,
                t("integrationEditor.tabAuthMethods", { ns: "agents" }),
              ),
            ]
          : [item("functioning", Plug, t("orgSettings.tabGeneral"))]),
      ],
    },
  ];

  return (
    <SettingsRailView
      param={SECTION_PARAM}
      tab={DEFINITION_TAB}
      label={t("detail.settings.definitionGroup", { ns: "agents" })}
      groups={groups}
      resolve={resolve}
      definitionSections={INTEGRATION_DEFINITION_SECTIONS}
    >
      {({ active }) => {
        const editorSection = definition
          ? DEFINITION_RAIL.find(([id]) => id === active)?.[1]
          : undefined;
        return definition && editorSection ? (
          <Suspense fallback={<EditorPanelSkeleton />}>
            <IntegrationDefinitionEditor
              detail={definition}
              section={editorSection}
              serverRead={serverRead}
            />
          </Suspense>
        ) : (
          <div className="p-6">
            <SettingsHeading title={t("orgSettings.tabGeneral")} description={null} />
            <IntegrationFunctioning detail={detail} />
          </div>
        );
      }}
    </SettingsRailView>
  );
}
