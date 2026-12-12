// SPDX-License-Identifier: Apache-2.0

/**
 * A package sheet's Définition: what the package IS for every space, edited in place by whoever
 * writes its home (`home_writable`) on the draft, else read in the same sections: an agent's in a
 * rail (`?section=`) and a skill's one form, disabled under the reason they are not editable, an
 * integration's own rail (`IntegrationDefinitionRail`), which reads the definition when it is not
 * edited. A published version's definition is not one of the draft's forms: it is said read-only,
 * its files readable in Fichiers.
 */

import { lazy, Suspense, type ReactNode } from "react";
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
import { EditorPanelSkeleton } from "../loading-skeletons";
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

function AgentDefinitionRail({
  detail,
  readOnly,
}: {
  detail: Versioned<AgentDetail>;
  /** Read, not edited: the notice above its disabled sections. */
  readOnly?: ReactNode;
}) {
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
          <AgentDefinitionEditor detail={detail} section={active} readOnly={readOnly} />
        </Suspense>
      )}
    </SettingsRailView>
  );
}

/**
 * Why the definition is not edited here: the home's role when it is the cause, else that it is
 * not editable here (a system package, one the organization does not own).
 */
function ReadOnlyNotice({
  type,
  system,
  homeSpaceId,
}: {
  type: PackageType;
  system: boolean;
  homeSpaceId: string | null | undefined;
}) {
  const { t } = useTranslation("agents");
  const refusal = system
    ? undefined
    : {
        refusal: "agents:sheet.roleLimit.editDefinition",
        needs: [packagePermission(type, "write")],
        spaceId: homeSpaceId ?? undefined,
      };
  return <RoleLimitNotice refusal={refusal}>{t("sheet.definitionReadOnly")}</RoleLimitNotice>;
}

/** A published version read: its definition is not the draft's forms; its files are in Fichiers. */
function VersionDefinition({ onOpenFiles }: { onOpenFiles: () => void }) {
  const { t } = useTranslation("agents");
  return (
    <div className="flex flex-col items-start gap-4 p-6" data-testid="sheet-definition-read-only">
      <RoleLimitNotice>{t("sheet.versionReadOnly")}</RoleLimitNotice>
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
  if (!query.data) return <EditorPanelSkeleton />;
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
  if (historical) return <VersionDefinition onOpenFiles={onOpenFiles} />;
  // Not edited here: the same sections, read.
  const readOnly = editable ? undefined : (
    <ReadOnlyNotice type={type} system={system} homeSpaceId={(agent ?? other)?.home_space_id} />
  );
  if (type === "integration") {
    return (
      <IntegrationDefinition
        packageId={packageId}
        definition={editable ? other : undefined}
        isOwned={isOwned}
        published={published}
      />
    );
  }
  if (agent) {
    // A summary read (`agents:run` without `agents:read`) carries no manifest: no form to fill.
    if (!agent.manifest) return <div className="p-6">{readOnly}</div>;
    return <AgentDefinitionRail detail={agent} readOnly={readOnly} />;
  }
  if (!other) return null;
  return (
    <Suspense fallback={<EditorPanelSkeleton />}>
      <PackageDefinitionEditor detail={other} readOnly={readOnly} />
    </Suspense>
  );
}
