// SPDX-License-Identifier: Apache-2.0

/**
 * A package's sheet (`/o/:org/packages/@scope/name`, a published version at `…/versions/:version`):
 * what the package IS for every space, decided once. Read in the space `PackageReadSpace` derives
 * (its home whenever the reader lists it), edited in its home. What a space does with it is that
 * space's Studio page, linked from the Aperçu.
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, Navigate, useLocation, useParams } from "react-router";
import { TriangleAlert } from "lucide-react";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { Button } from "@appstrate/ui/components/button";
import type { AgentDetail, OrgPackageItemDetail } from "@appstrate/shared-types";
import { readAgentMessage } from "@appstrate/core/agent-message";
import type { PackageType } from "@appstrate/core/validation";
import { ApiError } from "../api/client";
import { DetailTabPanel, DetailTabs, type DetailTab } from "../components/detail-tabs";
import { EmptyState, ResourceErrorState } from "../components/page-states";
import { NotFoundPage } from "../components/route-gate";
import { PackageReadSpace } from "../components/package-read-space";
import { VersionBanners } from "../components/version-banners";
import { CreateVersionModal } from "../components/create-version-modal";
import { PackageActionsDropdown } from "../components/package-detail/package-actions-dropdown";
import { PackageOwnershipNotice } from "../components/package-detail/package-ownership";
import { PackageVersionsSection } from "../components/package-detail/package-versions-section";
import { PackageFilesView } from "../components/package-files/package-files-view";
import { PackageUsage } from "../components/package-detail/package-usage";
import { SheetAccess } from "../components/package-sheet/sheet-access";
import { SheetDefinition } from "../components/package-sheet/sheet-definition";
import { SheetTools } from "../components/package-sheet/sheet-tools";
import { PackageSheetSkeleton, SheetHeader } from "../components/package-sheet/sheet-header";
import { SheetOverview } from "../components/package-sheet/sheet-overview";
import { SHEET_TAB_LABEL, sheetTabsOf } from "../components/package-sheet/sheet-tabs";
import { EditorDirtyReportContext } from "../hooks/use-editor-state";
import { useToolPolicyView } from "../hooks/use-integrations";
import { libraryRow, useCatalogueLibrary, type LibraryPackageItem } from "../hooks/use-library";
import { usePermissions } from "../hooks/use-permissions";
import {
  useAgentBundleExport,
  usePackageDetail,
  usePackageDownload,
  useVersionDetail,
  type Versioned,
} from "../hooks/use-packages";
import { useSheetPath } from "../hooks/use-scope";
import { useTabWithHash } from "../hooks/use-tab-with-hash";
import { decidesTools } from "../lib/integration-tool-policy";
import { isQueryInFlight } from "../lib/query-state";
import { getVersionRedirect, hasActualChanges } from "../lib/version-helpers";
import type { SheetTab } from "../lib/addresses";

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value ? value : fallback;
}

export function PackageSheetPage() {
  const { scope, name, version } = useParams<{ scope: string; name: string; version?: string }>();
  const packageId = `${scope}/${name}`;
  const library = useCatalogueLibrary();
  const row = libraryRow(library.data, packageId);
  if (library.error) return <ResourceErrorState error={library.error} />;
  if (!library.data) return <PackageSheetSkeleton />;
  // The library lists every package the reader may read somewhere: none, no such address for them.
  // Not while it is being read again: a package just created or imported is not in the copy a write
  // invalidated.
  if (!row) return library.isFetching ? <PackageSheetSkeleton /> : <NotFoundPage />;
  const type = row.type;
  // Nobody writes a system package: the organization owns every other one.
  const system = row.source === "system";
  return (
    <PackageReadSpace pending={<PackageSheetSkeleton row={row} />}>
      {/* One body per package and version: the modals it opens hold that package's state. */}
      <PackageSheetBody
        key={`${packageId}@${version ?? ""}`}
        type={type}
        row={row}
        system={system}
        packageId={packageId}
        versionParam={version}
      />
    </PackageReadSpace>
  );
}

function PackageSheetBody({
  type,
  row,
  system,
  packageId,
  versionParam,
}: {
  type: PackageType;
  row: LibraryPackageItem;
  system: boolean;
  packageId: string;
  versionParam: string | undefined;
}) {
  const { t } = useTranslation(["agents", "settings", "common"]);
  const { scope, name } = useParams<{ scope: string; name: string }>();
  const { search } = useLocation();
  const sheet = useSheetPath();
  const isVersionView = !!versionParam;

  const detailQuery = usePackageDetail(type, packageId);
  const { data: detail, error } = detailQuery;
  const agent = type === "agent" ? (detail as Versioned<AgentDetail> | undefined) : undefined;
  const other =
    type !== "agent" ? (detail as Versioned<OrgPackageItemDetail> | undefined) : undefined;
  const base = agent ?? other;

  const versionQuery = useVersionDetail(type, packageId, versionParam);
  const { data: versionDetail, error: versionError } = versionQuery;

  // The server's flag gates publishing; the comparison only decides whether a diff has content.
  const hasTimestampChanges = !system && !!base?.has_unarchived_changes;
  const latestDiffQuery = useVersionDetail(
    type,
    packageId,
    hasTimestampChanges ? "latest" : undefined,
  );
  const hasArchivableChanges =
    hasTimestampChanges &&
    (!latestDiffQuery.data ||
      hasActualChanges(
        latestDiffQuery.data,
        base?.manifest,
        agent ? agent.prompt : (other?.content ?? null),
      ));

  // « Utilisé par »: the packages declaring it, the agents apart (no package declares an agent).
  const dependents = type === "agent" ? undefined : other?.dependents;
  const download = usePackageDownload(scope, name);
  const downloadBundle = useAgentBundleExport(scope, name);

  // The tools waiting for the organization's decision, counted on the « Outils » tab. Whoever
  // decides for the organization (or writes the package's home) reads its view; anyone else the space's.
  const { can } = usePermissions();
  const decides = decidesTools(can, base);
  const toolPolicy = useToolPolicyView(
    type === "integration" && base ? packageId : undefined,
    decides,
  ).data;
  const pendingTools =
    toolPolicy?.tools.filter((tool) => tool.organization_status === "pending").length ?? 0;

  const tabs = sheetTabsOf(row);
  const [tab, setTab] = useTabWithHash<SheetTab>(tabs, "overview");
  const [creatingVersion, setCreatingVersion] = useState(false);
  const [editorDirty, setEditorDirty] = useState(false);

  const historicalName = isVersionView
    ? stringOr(versionDetail?.manifest?.display_name, row.name || packageId)
    : undefined;
  const displayName =
    historicalName ?? (agent?.display_name || other?.name || row.name || packageId);

  if (isQueryInFlight(detailQuery) || (isVersionView && isQueryInFlight(versionQuery)))
    return <PackageSheetSkeleton row={row} />;
  // Read in the package's own space, home first: no other space of the reader's would read it.
  if (error || !detail || !base)
    return (
      <ResourceErrorState
        error={error}
        hint={t("error.resourceUnavailableHintAcross", { ns: "common" })}
      />
    );

  // A published version whose stored archive is unavailable EXISTS: say so, the sheet one click away.
  if (
    isVersionView &&
    versionError instanceof ApiError &&
    versionError.code === "version_artifact_unavailable"
  ) {
    return (
      <EmptyState
        message={t("error.generic", { ns: "common" })}
        hint={t("files.errorMissingArtifact")}
        icon={TriangleAlert}
        tone="danger"
      >
        <Button variant="outline" size="sm" render={<Link to={sheet(packageId)} />}>
          {t("btn.back", { ns: "common" })}
        </Button>
      </EmptyState>
    );
  }

  const versionResult = getVersionRedirect({
    basePath: sheet(packageId),
    versionParam,
    versionDetail,
    liveVersion: base.version,
    hasArchivableChanges,
  });
  if ("redirect" in versionResult) return <Navigate to={versionResult.redirect} replace />;
  const { isHistoricalVersion } = versionResult;

  const versionLabel = isHistoricalVersion ? versionDetail?.version : undefined;
  const downloadVersion = versionLabel ?? base.version ?? undefined;
  // The version exported, once read: a draft ahead of it may take another message.
  const exported = isHistoricalVersion ? versionDetail : latestDiffQuery.data;
  const exportedMessage = exported ? readAgentMessage(exported.manifest) : agent?.message;
  // The home's verdict, never the space read in: nobody writes a system package or a version.
  const homeWritable = !!base.home_writable;
  const editable = homeWritable && !system && !isHistoricalVersion;
  const published = (base.version_count ?? 0) > 0;
  const unsavedReason = editorDirty ? t("detail.unsavedBlocksAction") : undefined;
  const description = isHistoricalVersion
    ? stringOr(versionDetail?.manifest?.description, "")
    : (agent?.description ?? other?.description ?? row.description ?? "");

  const file = new URLSearchParams(search).get("file") ?? undefined;

  const tabDefs: DetailTab<SheetTab>[] = tabs.map((value) => ({
    value,
    label: t(SHEET_TAB_LABEL[value].labelKey),
    icon: SHEET_TAB_LABEL[value].icon,
    count: value === "tools" ? pendingTools : undefined,
  }));

  const actions = (
    <>
      <PackageActionsDropdown
        packageId={packageId}
        type={type}
        assistant={row.is_assistant}
        detail={base}
        isHistoricalVersion={isHistoricalVersion}
        downloadVersion={downloadVersion}
        onDownload={download}
        onDownloadBundle={type === "agent" ? downloadBundle : undefined}
        messageRequired={exportedMessage?.required}
        onCreateVersion={() => setCreatingVersion(true)}
        createVersionBlockedReason={unsavedReason}
      />
    </>
  );

  return (
    <EditorDirtyReportContext.Provider value={setEditorDirty}>
      <DetailTabs value={tab} onChange={setTab}>
        <SheetHeader
          type={type}
          packageId={packageId}
          title={displayName}
          icon={agent?.icon ?? other?.icon}
          color={agent?.color}
          version={downloadVersion}
          historical={isHistoricalVersion}
          assistant={row.is_assistant}
          tabs={tabDefs}
          actions={actions}
        />

        <VersionBanners
          isHistorical={isHistoricalVersion}
          versionDetail={versionDetail}
          activeUrl={sheet(packageId)}
        />

        {/* Said here, not on the Studio pages: the sheet's menu is where a package is duplicated.
            An agent's header already marks a system agent. */}
        {system && type !== "agent" && (
          <Alert variant="info" className="mb-4">
            <AlertDescription>{t("ownership.readOnly")}</AlertDescription>
          </Alert>
        )}

        {/* Nothing published and the working copy is not this reader's: says it runs nowhere yet. */}
        <PackageOwnershipNotice
          type={type}
          forkedFrom={base.forked_from ?? null}
          draftReadOnly={base.definition === "draft" && !homeWritable}
        />

        <DetailTabPanel value="overview">
          <SheetOverview
            type={type}
            row={row}
            agent={agent}
            other={other}
            description={description}
            manifest={isHistoricalVersion ? versionDetail?.manifest : base.manifest}
            content={isHistoricalVersion ? versionDetail?.content : other?.content}
            historical={isHistoricalVersion}
            onOpenTab={setTab}
          />
        </DetailTabPanel>

        <DetailTabPanel value="definition" framed>
          <SheetDefinition
            type={type}
            packageId={packageId}
            agent={agent}
            other={other}
            editable={editable}
            historical={isHistoricalVersion}
            system={system}
            onOpenFiles={() => setTab("files")}
          />
        </DetailTabPanel>

        {tabs.includes("tools") && (
          <DetailTabPanel value="tools" framed>
            <SheetTools
              packageId={packageId}
              row={row}
              definition={editable ? other : undefined}
              decides={decides}
              system={system}
              published={published}
            />
          </DetailTabPanel>
        )}

        <DetailTabPanel value="files" framed>
          <PackageFilesView
            key={file}
            type={type}
            packageId={packageId}
            initialVersion={versionLabel}
            initialPath={file}
            editable={editable}
          />
        </DetailTabPanel>

        {tabs.includes("versions") && (
          <DetailTabPanel value="versions" framed>
            {/* Restoring writes the draft, deleting removes a version: both judged in the HOME space. */}
            <PackageVersionsSection
              type={type}
              packageId={packageId}
              canRestore={!system && homeWritable}
              canDelete={!system && !!base.home_deletable}
              onCreate={editable ? () => setCreatingVersion(true) : undefined}
              hasUnarchivedChanges={hasArchivableChanges && !isVersionView}
            />
          </DetailTabPanel>
        )}

        {tabs.includes("access") && (
          <DetailTabPanel value="access" framed>
            <SheetAccess row={row} />
          </DetailTabPanel>
        )}

        {dependents && (
          <DetailTabPanel value="used-by">
            <PackageUsage
              agentIds={dependents
                .filter((dependent) => dependent.type === "agent")
                .map((dependent) => dependent.id)}
              packages={dependents.filter((dependent) => dependent.type !== "agent")}
            />
          </DetailTabPanel>
        )}

        {/* Mounted only while open: any way of closing a form modal abandons its input. */}
        {creatingVersion && editable && (
          <CreateVersionModal
            onClose={() => setCreatingVersion(false)}
            type={type}
            packageId={packageId}
            hasUnarchivedChanges={hasTimestampChanges}
            etag={base.etag}
            messageRequired={!!agent?.message?.required}
          />
        )}
      </DetailTabs>
    </EditorDirtyReportContext.Provider>
  );
}
