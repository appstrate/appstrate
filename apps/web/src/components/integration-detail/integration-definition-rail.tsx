// SPDX-License-Identifier: Apache-2.0

/**
 * An integration's Définition on its sheet: what it IS for every space, edited in place by whoever
 * writes its draft (identity, source, auth methods, declared tools), else read (`functioning`, the
 * tool catalogue). What is set in a space (authentication, access, the tool review) is its Studio
 * page's Configuration.
 */

import { lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";
import { IdCard, KeyRound, Plug, Server, Wrench } from "lucide-react";
import type { OrgPackageItemDetail } from "@appstrate/shared-types";
import { isUnauthenticatedIntegration } from "@appstrate/core/integration";
import type { IntegrationDefinitionSection } from "../../pages/package-editor";
import type { useIntegrationDetail } from "../../hooks/use-integrations";
import type { Versioned } from "../../hooks/use-packages";
import { usePermissions } from "../../hooks/use-permissions";
import { toolSnapshot } from "../../lib/integration-tool-snapshot";
import { readIntegrationSource } from "../../lib/package-manifest";
import { serverReadAvailability } from "../../lib/integration-server-sync";
import { resolveIntegrationDefinitionSection } from "../../lib/integration-settings-sections";
import {
  INTEGRATION_DEFINITION_SECTIONS,
  SECTION_PARAM,
  type IntegrationDefinitionRailSection,
} from "../../lib/settings-section-href";
import { SettingsSkeleton } from "../loading-skeletons";
import { SettingsHeading } from "../settings/settings-heading";
import type { SectionRailItem } from "../settings/section-rail";
import { SettingsRailView, type SettingsRailGroup } from "../settings/settings-rail-view";
import { IntegrationFunctioning } from "../package-detail/integration-structure";
import { IntegrationToolsSection } from "../integration-editor/integration-tools-section";
import type { ToolPolicyAccess } from "../integration-editor/integration-tool-policy-section";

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
    ["tools", "tools"],
  ];

/** The tab the rail lives in on the sheet. */
const DEFINITION_TAB = "definition";

export function IntegrationDefinitionRail({
  packageId,
  detail,
  definition,
  isOwned,
  published,
}: {
  packageId: string;
  detail: NonNullable<ReturnType<typeof useIntegrationDetail>["data"]>;
  /**
   * The package draft, present when the reader may change the definition (`home_writable`): its
   * sections are then edited here. Absent, the definition stays a read.
   */
  definition?: Versioned<OrgPackageItemDetail>;
  /** A fork of a system integration is offered on a system one's catalogue. */
  isOwned: boolean;
  /** A version is published: the server's tools are read from the latest one. */
  published: boolean;
}) {
  const { t } = useTranslation(["settings", "agents"]);
  const { can } = usePermissions();
  // The identity read calls the server of the DRAFT, published or not: the copy this editor writes.
  // A reader without the draft reads the saved one. The tool listing is read from the latest
  // PUBLISHED version: its availability follows the published manifest.
  const readAvailability = (
    manifest: NonNullable<NonNullable<typeof definition>["manifest"] | typeof detail.manifest>,
  ) =>
    serverReadAvailability(readIntegrationSource(manifest.source), {
      unauthenticated: isUnauthenticatedIntegration(manifest),
      mayProxy: can("credential-proxy:call-own"),
      hasConnection: detail.auths.some((auth) => auth.connections.length > 0),
    });
  const serverRead = readAvailability(definition?.manifest ?? detail.manifest);
  const snapshot = toolSnapshot(detail, readAvailability(detail.manifest), published);
  // The author declares the listed tools here; reviewing them is a space's (its Configuration).
  const toolPolicy: ToolPolicyAccess | undefined =
    snapshot && definition ? { packageId, review: false, organization: false } : undefined;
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
        item("tools", Wrench, t("integrationEditor.tabTools", { ns: "agents" })),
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
          <Suspense fallback={<SettingsSkeleton />}>
            <IntegrationDefinitionEditor
              detail={definition}
              section={editorSection}
              toolCatalog={detail.tool_catalog ?? []}
              snapshot={snapshot}
              serverRead={serverRead}
              toolPolicy={toolPolicy}
            />
          </Suspense>
        ) : active === "functioning" ? (
          <div className="p-6">
            <SettingsHeading title={t("orgSettings.tabGeneral")} description={null} />
            <IntegrationFunctioning detail={detail} />
          </div>
        ) : (
          <div className="p-6">
            <SettingsHeading
              title={t("integrationEditor.tabTools", { ns: "agents" })}
              description={t("integrationEditor.description.tools", { ns: "agents" })}
            />
            <IntegrationToolsSection
              packageId={packageId}
              tools={detail.tool_catalog ?? []}
              allowUndeclaredTools={detail.allow_undeclared_tools}
              snapshot={snapshot}
              forkable={!isOwned}
            />
          </div>
        );
      }}
    </SettingsRailView>
  );
}
