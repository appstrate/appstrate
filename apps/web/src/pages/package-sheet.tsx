// SPDX-License-Identifier: Apache-2.0

/**
 * A package's sheet (`/o/:org/packages/@scope/name`, a published version at `…/versions/:version`):
 * what the package IS for every space, decided once. Read in the space `PackageReadSpace` derives
 * (its home whenever the reader lists it), edited in its home. What a space does with it is that
 * space's Studio page, linked from the Aperçu.
 */

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, Navigate, useLocation, useParams } from "react-router-dom";
import { TriangleAlert } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import type { AgentDetail, OrgPackageItemDetail } from "@appstrate/shared-types";
import type { PackageType } from "@appstrate/core/validation";
import { ApiError } from "../api/client";
import { DetailTabPanel, DetailTabs, type DetailTab } from "../components/detail-tabs";
import { EmptyState, ResourceErrorState } from "../components/page-states";
import { NotFoundPage } from "../components/route-gate";
import { PackageReadSpace } from "../components/package-read-space";
import { VersionBanners } from "../components/version-banners";
import { CreateVersionModal } from "../components/create-version-modal";
import { AgentRunButton } from "../components/package-detail/agent-run-button";
import { PackageActionsDropdown } from "../components/package-detail/package-actions-dropdown";
import { PackageCommonSection } from "../components/package-detail/package-common-section";
import { PackageOwnershipNotice } from "../components/package-detail/package-ownership";
import { PackageUsage } from "../components/package-detail/package-usage";
import { isOwnedSource } from "../components/package-detail/owned-source";
import { SheetDefinition } from "../components/package-sheet/sheet-definition";
import { PackageSheetSkeleton, SheetHeader } from "../components/package-sheet/sheet-header";
import { SheetOverview } from "../components/package-sheet/sheet-overview";
import { SHEET_TAB_LABEL, sheetTabsOf } from "../components/package-sheet/sheet-tabs";
import { SheetPackageProvider } from "../hooks/sheet-package";
import { useDocumentTitle } from "../hooks/use-document-title";
import { EditorDirtyReportContext } from "../hooks/use-editor-state";
import { libraryRow, useCatalogueLibrary, type LibraryPackageItem } from "../hooks/use-library";
import { useCurrentOrgId, useOrg } from "../hooks/use-org";
import {
  useAgentBundleExport,
  useAgentsAmong,
  usePackageDetail,
  usePackageDownload,
  useVersionDetail,
  type Versioned,
} from "../hooks/use-packages";
import { useCurrentSpaceId, useSheetPath } from "../hooks/use-scope";
import { useTabWithHash } from "../hooks/use-tab-with-hash";
import { SECTION_PARAM, sectionHref } from "../lib/settings-section-href";
import { isQueryInFlight } from "../lib/query-state";
import { getVersionRedirect, hasActualChanges } from "../lib/version-helpers";
import type { SheetTab } from "../lib/addresses";
import { TOOLBAR_ACTION } from "../lib/toolbar-button";
import { setActingSpace } from "../stores/scope-memory-store";

const DEFINITION_TAB = "definition";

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
  if (!row) return <NotFoundPage />;
  const type = row.type;
  const tabCount = sheetTabsOf(type, { system: row.source === "system" }).length;
  return (
    <SheetPackageProvider value={{ type, id: packageId }}>
      <PackageReadSpace pending={<PackageSheetSkeleton tabs={tabCount} />}>
        {/* One body per package and version: the modals it opens hold that package's state. */}
        <PackageSheetBody
          key={`${packageId}@${version ?? ""}`}
          type={type}
          row={row}
          packageId={packageId}
          versionParam={version}
        />
      </PackageReadSpace>
    </SheetPackageProvider>
  );
}

function PackageSheetBody({
  type,
  row,
  packageId,
  versionParam,
}: {
  type: PackageType;
  row: LibraryPackageItem;
  packageId: string;
  versionParam: string | undefined;
}) {
  const { t } = useTranslation(["agents", "settings", "common"]);
  const { scope, name } = useParams<{ scope: string; name: string }>();
  const { pathname, search } = useLocation();
  const orgId = useCurrentOrgId();
  const readSpace = useCurrentSpaceId();
  // A write that names no space (the draft's editors, a definition's helpers) acts in the space the
  // sheet reads in, its home whenever the reader lists it, where the server judges it anyway. A
  // space picked to act in (« Lancer dans… ») lasts until the address changes.
  useEffect(() => {
    if (orgId) setActingSpace(orgId, readSpace);
  }, [orgId, pathname, readSpace]);
  const sheet = useSheetPath();
  const { currentOrg } = useOrg();
  const isVersionView = !!versionParam;

  const detailQuery = usePackageDetail(type, packageId);
  const { data: detail, error } = detailQuery;
  const agent = type === "agent" ? (detail as Versioned<AgentDetail> | undefined) : undefined;
  const other =
    type !== "agent" ? (detail as Versioned<OrgPackageItemDetail> | undefined) : undefined;
  const base = agent ?? other;
  const source = base?.source;
  const isOwned = isOwnedSource(source);
  const system = source === "system";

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

  const usedByIds = type === "agent" ? undefined : other?.agents.map((entry) => entry.id);
  const usedBy = useAgentsAmong(usedByIds, true);
  const download = usePackageDownload(scope, name);
  const downloadBundle = useAgentBundleExport(scope, name);

  const tabs = sheetTabsOf(type, { system: row.source === "system" });
  const [tab, setTab] = useTabWithHash<SheetTab>(tabs, "overview");
  const [creatingVersion, setCreatingVersion] = useState(false);
  const [editorDirty, setEditorDirty] = useState(false);

  const historicalName = isVersionView
    ? stringOr(versionDetail?.manifest?.display_name, row.name || packageId)
    : undefined;
  const displayName =
    historicalName ?? (agent?.display_name || other?.name || row.name || packageId);
  useDocumentTitle([{ label: displayName }]);

  if (isQueryInFlight(detailQuery) || (isVersionView && isQueryInFlight(versionQuery)))
    return <PackageSheetSkeleton tabs={tabs.length} />;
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
  // The home's verdict, never the space read in: nobody writes a system package or a version.
  const homeWritable = !!base.home_writable;
  const editable = homeWritable && isOwned && !isHistoricalVersion;
  const canCreateVersion = editable;
  const published = (base.version_count ?? 0) > 0;
  const unsavedReason = editorDirty ? t("detail.unsavedBlocksAction") : undefined;
  const description = isHistoricalVersion
    ? stringOr(versionDetail?.manifest?.description, "")
    : (agent?.description ?? other?.description ?? row.description ?? "");

  // Fichiers' raw manifest is edited over Identité, in Définition.
  const definitionHref = (section: string, extra?: Record<string, string>) =>
    sectionHref(pathname, DEFINITION_TAB, SECTION_PARAM, section, extra);
  const manifestSection = editable ? (type === "integration" ? "identity" : "general") : undefined;
  const file = new URLSearchParams(search).get("file") ?? undefined;
  const versionsProps = {
    // Restoring writes the draft, deleting removes a version: both judged in the HOME space.
    canRestore: !system && homeWritable,
    canDelete: !system && !!base.home_deletable,
    onCreate: canCreateVersion ? () => setCreatingVersion(true) : undefined,
    hasUnarchivedChanges: hasArchivableChanges && !isVersionView,
  };

  const tabDefs: DetailTab<SheetTab>[] = tabs.map((value) => ({
    value,
    label: t(SHEET_TAB_LABEL[value].labelKey),
    icon: SHEET_TAB_LABEL[value].icon,
  }));
  const provenance = system
    ? t("catalogue.sourceSystem", { ns: "settings" })
    : t("catalogue.sourceOrg", { ns: "settings", name: currentOrg?.name ?? "" });
  const usedByCount = !usedByIds || usedBy.isError ? null : usedBy.data?.length;

  const actions = (
    <>
      {type === "agent" && (
        // « Lancer dans… »: the space it runs in is picked beside it.
        <AgentRunButton
          packageId={packageId}
          versionLabel={versionLabel}
          variant="outline"
          size="sm"
          className={TOOLBAR_ACTION}
          unsavedReason={unsavedReason}
          picker
        />
      )}
      <PackageActionsDropdown
        packageId={packageId}
        type={type}
        detail={base}
        row={row}
        isHistoricalVersion={isHistoricalVersion}
        downloadVersion={downloadVersion}
        onDownload={download}
        onDownloadBundle={type === "agent" ? downloadBundle : undefined}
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
          system={system}
          provenance={provenance}
          tabs={tabDefs}
          actions={actions}
        />

        <VersionBanners
          isHistorical={isHistoricalVersion}
          versionDetail={versionDetail}
          activeUrl={sheet(packageId)}
        />

        {/* Nothing published and the working copy is not this reader's: says why Run is greyed out. */}
        <PackageOwnershipNotice
          type={type}
          isOwned={isOwned}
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
            usedByCount={usedByCount}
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
            isOwned={isOwned}
            published={published}
            onOpenFiles={() => setTab("files")}
          />
        </DetailTabPanel>

        <DetailTabPanel value="files" framed>
          <PackageCommonSection
            section="files"
            type={type}
            packageId={packageId}
            file={file}
            href={definitionHref}
            version={versionLabel}
            manifestSection={manifestSection}
            versions={versionsProps}
          />
        </DetailTabPanel>

        {tabs.includes("versions") && (
          <DetailTabPanel value="versions" framed>
            <PackageCommonSection
              section="versions"
              type={type}
              packageId={packageId}
              file={undefined}
              href={definitionHref}
              versions={versionsProps}
            />
          </DetailTabPanel>
        )}

        {usedByIds && (
          <DetailTabPanel value="used-by">
            <PackageUsage agentIds={usedByIds} />
          </DetailTabPanel>
        )}

        {/* Mounted only while open: any way of closing a form modal abandons its input. */}
        {creatingVersion && canCreateVersion && (
          <CreateVersionModal
            onClose={() => setCreatingVersion(false)}
            type={type}
            packageId={packageId}
            hasUnarchivedChanges={hasTimestampChanges}
            etag={base.etag}
          />
        )}
      </DetailTabs>
    </EditorDirtyReportContext.Provider>
  );
}
