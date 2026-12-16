// SPDX-License-Identifier: Apache-2.0

/**
 * An integration's sheet › « Outils »: its tools for the whole organization. Whoever writes the
 * draft edits the declaration here too, inside the draft editor (its save bar, its unsaved guard);
 * any other reader reads it. The decisions of the tab apply at once, for whoever decides.
 */

import { lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";
import type { OrgPackageItemDetail } from "@appstrate/shared-types";
import { useIntegrationDetail, useToolPolicyView } from "../../hooks/use-integrations";
import type { LibraryPackageItem } from "../../hooks/use-library";
import type { Versioned } from "../../hooks/use-packages";
import { usePermissions } from "../../hooks/use-permissions";
import { manifestServerRead, toolSnapshot } from "../../lib/integration-tool-snapshot";
import { ToolsTabSkeleton } from "../loading-skeletons";
import { ResourceErrorState } from "../page-states";
import { SettingsHeading } from "../settings/settings-heading";
import {
  IntegrationToolsTab,
  type IntegrationToolsTabProps,
} from "../integration-tools/integration-tools-tab";

const IntegrationDefinitionEditor = lazy(() =>
  import("../../pages/package-editor").then((module) => ({
    default: module.IntegrationDefinitionEditor,
  })),
);

export function SheetTools({
  packageId,
  row,
  definition,
  decides,
  system,
  published,
}: {
  packageId: string;
  row: Pick<LibraryPackageItem, "placements" | "active_by_default" | "source_kind">;
  /** The package draft, when the reader writes it: the declaration is then edited here. */
  definition?: Versioned<OrgPackageItemDetail>;
  /** The reader decides for the organization: `org-integrations:configure`, or the home's writer. */
  decides: boolean;
  system: boolean;
  /** A version is published: the server's tools are read from the latest one. */
  published: boolean;
}) {
  const { t } = useTranslation("agents");
  const { can } = usePermissions();
  const query = useIntegrationDetail(packageId);
  const policyQuery = useToolPolicyView(packageId, decides);
  const error = query.error ?? policyQuery.error;
  if (error) return <ResourceErrorState error={error} />;
  const detail = query.data;
  const policy = policyQuery.data;
  if (!detail || !policy) return <ToolsTabSkeleton />;
  const tab: Omit<IntegrationToolsTabProps, "edit"> = {
    packageId,
    detail,
    policy,
    remote: row.source_kind === "remote",
    snapshot: toolSnapshot(
      detail,
      manifestServerRead(detail.manifest, detail, can("credential-proxy:call-own")),
      published,
    ),
    decides,
    spaces: {
      active: row.placements.filter((placement) => placement.state === "active").length,
      everywhere: row.active_by_default,
    },
    forkable: system,
  };
  return definition ? (
    <Suspense fallback={<ToolsTabSkeleton />}>
      <IntegrationDefinitionEditor detail={definition} section="tools" toolsTab={tab} />
    </Suspense>
  ) : (
    <div className="flex flex-col gap-4 p-6">
      <SettingsHeading
        title={t("integrationEditor.tabTools")}
        description={t("integrationEditor.description.tools")}
        className="mb-2"
      />
      <IntegrationToolsTab {...tab} />
    </div>
  );
}
