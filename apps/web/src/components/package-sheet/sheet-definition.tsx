// SPDX-License-Identifier: Apache-2.0

/**
 * A package sheet's Définition: what the package IS for every space, edited in place by whoever
 * writes its home (`home_writable`) on the draft, else said read-only (its files stay readable in
 * Fichiers). An agent's sections sit in a rail (`?section=`), a skill has one form, an integration
 * its own rail (`IntegrationDefinitionRail`), which reads the definition when it is not edited.
 */

import { lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";
import { Boxes, Braces, IdCard, Sparkles } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import type { AgentDetail, OrgPackageItemDetail } from "@appstrate/shared-types";
import type { PackageType } from "@appstrate/core/validation";
import { packagePermission } from "@appstrate/core/permissions";
import type { Versioned } from "../../hooks/use-packages";
import { useIntegrationDetail } from "../../hooks/use-integrations";
import {
  AGENT_DEFINITION_SECTIONS,
  SECTION_PARAM,
  type AgentDefinitionSection,
} from "../../lib/settings-section-href";
import { EditorPanelSkeleton, SettingsSkeleton } from "../loading-skeletons";
import { ResourceErrorState } from "../page-states";
import { RoleLimitNotice } from "../role-limit-notice";
import { SettingsRailView } from "../settings/settings-rail-view";
import { IntegrationDefinitionRail } from "../integration-detail/integration-definition-rail";

const AgentDefinitionEditor = lazy(() =>
  import("../../pages/package-editor").then((module) => ({
    default: module.AgentDefinitionEditor,
  })),
);
const PackageDefinitionEditor = lazy(() =>
  import("../../pages/package-editor").then((module) => ({
    default: module.PackageDefinitionEditor,
  })),
);

const AGENT_SECTION_ITEMS: readonly {
  id: AgentDefinitionSection;
  icon: typeof IdCard;
  labelKey: string;
}[] = [
  { id: "general", icon: IdCard, labelKey: "editor.tabGeneral" },
  { id: "schema", icon: Braces, labelKey: "editor.tabSchema" },
  { id: "skills", icon: Sparkles, labelKey: "common:nav.skills" },
  { id: "integrations", icon: Boxes, labelKey: "common:nav.integrations" },
];

const resolveAgentSection = (requested: string | null): AgentDefinitionSection =>
  (AGENT_DEFINITION_SECTIONS as readonly string[]).includes(requested ?? "")
    ? (requested as AgentDefinitionSection)
    : "general";

function AgentDefinitionRail({ detail }: { detail: Versioned<AgentDetail> }) {
  const { t } = useTranslation(["agents", "common"]);
  const label = t("detail.settings.definitionGroup");
  return (
    <SettingsRailView
      param={SECTION_PARAM}
      tab="definition"
      label={label}
      groups={[
        {
          title: label,
          items: AGENT_SECTION_ITEMS.map(({ id, icon, labelKey }) => ({
            id,
            icon,
            label: t(labelKey),
          })),
        },
      ]}
      resolve={resolveAgentSection}
      definitionSections={AGENT_DEFINITION_SECTIONS}
    >
      {({ active }) => (
        <Suspense fallback={<EditorPanelSkeleton />}>
          <AgentDefinitionEditor detail={detail} section={active} />
        </Suspense>
      )}
    </SettingsRailView>
  );
}

/** The definition nobody edits here: a version read, a system package, a role that does not write the home. */
function ReadOnlyDefinition({
  type,
  historical,
  system,
  homeSpaceId,
  onOpenFiles,
}: {
  type: PackageType;
  historical: boolean;
  system: boolean;
  homeSpaceId: string | null | undefined;
  onOpenFiles: () => void;
}) {
  const { t } = useTranslation("agents");
  // The home's role is blamed only where a role is the cause: not on a version or a system package.
  const refusal =
    historical || system
      ? undefined
      : {
          refusal: "agents:sheet.roleLimit.editDefinition",
          needs: [packagePermission(type, "write")],
          spaceId: homeSpaceId ?? undefined,
        };
  return (
    <div className="flex flex-col items-start gap-4 p-6" data-testid="sheet-definition-read-only">
      <RoleLimitNotice refusal={refusal}>
        {historical ? t("sheet.versionReadOnly") : t("sheet.definitionReadOnly")}
      </RoleLimitNotice>
      <Button variant="outline" size="sm" onClick={onOpenFiles}>
        {t("packageOverview.openFiles")}
      </Button>
    </div>
  );
}

function IntegrationDefinition({
  packageId,
  definition,
  isOwned,
  published,
}: {
  packageId: string;
  definition?: Versioned<OrgPackageItemDetail>;
  isOwned: boolean;
  published: boolean;
}) {
  const query = useIntegrationDetail(packageId);
  if (query.error) return <ResourceErrorState error={query.error} />;
  if (!query.data) return <SettingsSkeleton className="p-6" />;
  return (
    <IntegrationDefinitionRail
      packageId={packageId}
      detail={query.data}
      definition={definition}
      isOwned={isOwned}
      published={published}
    />
  );
}

export function SheetDefinition({
  type,
  packageId,
  agent,
  other,
  editable,
  historical,
  system,
  isOwned,
  published,
  onOpenFiles,
}: {
  type: PackageType;
  packageId: string;
  agent?: Versioned<AgentDetail>;
  other?: Versioned<OrgPackageItemDetail>;
  /** The reader writes the draft: its home grants it, and the live package is read. */
  editable: boolean;
  historical: boolean;
  system: boolean;
  isOwned: boolean;
  published: boolean;
  onOpenFiles: () => void;
}) {
  // An integration read live keeps its rail: it reads the definition a writer would edit.
  if (type === "integration" && !historical) {
    return (
      <IntegrationDefinition
        packageId={packageId}
        definition={editable ? other : undefined}
        isOwned={isOwned}
        published={published}
      />
    );
  }
  if (editable && agent) return <AgentDefinitionRail detail={agent} />;
  if (editable && other && type === "skill") {
    return (
      <Suspense fallback={<EditorPanelSkeleton />}>
        <PackageDefinitionEditor detail={other} />
      </Suspense>
    );
  }
  return (
    <ReadOnlyDefinition
      type={type}
      historical={historical}
      system={system}
      homeSpaceId={(agent ?? other)?.home_space_id}
      onOpenFiles={onOpenFiles}
    />
  );
}
