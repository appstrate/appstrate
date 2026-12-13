// SPDX-License-Identifier: Apache-2.0

/**
 * The integration index: what this space can use. Like every index it holds the ACTIVE set; one
 * placed here but switched off, or never switched on, is in the space library. In « Tous
 * les espaces » it lists every space the reader reaches, each integration once naming its spaces;
 * creating and importing act in the page's space (`useSpaceAction`), handed to their dialogs.
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Boxes } from "lucide-react";
import { PageHeader } from "../components/page-header";
import { CardGrid } from "../components/card-grid";
import { PackageCard, PackageCardSkeleton } from "../components/package-card";
import { ListViewTabs } from "../components/list-view-tabs";
import { packageCardItem } from "../lib/package-card-item";
import { isSpaceId, packageRest, type SpaceId } from "../lib/addresses";
import { useListView } from "../stores/list-view-store";
import { DataTable } from "../components/data-table";
import { ListFooter, ListToolbar, type FilterSpec } from "../components/list-toolbar";
import {
  EmptyState,
  EmptyStateAction,
  NoMatchState,
  SpaceFilterEmpty,
} from "../components/page-states";
import { CreationHandoffModal } from "../components/creation-handoff-modal";
import { ImportModal } from "../components/import-modal";
import { SpaceLibraryHint } from "../components/space-library-hint";
import { CreatePackageModal } from "../components/create-package-modal";
import {
  INTEGRATION_ORIGINS,
  INTEGRATION_SOURCES,
  filterIntegrations,
} from "../lib/integration-collection";
import { useListParams } from "../lib/list-params";
import { useSearchPlaceholder } from "../lib/search-placeholder";
import { useConnectionCounts } from "../hooks/use-me-connections";
import { usePackageList } from "../hooks/use-packages";
import { useOrg } from "../hooks/use-org";
import { useColumnVisibility } from "../stores/column-visibility-store";
import { useSpansSpaces } from "../hooks/use-spans-spaces";
import { useSpaceFilter } from "../hooks/use-space-filter";
import { showsTeamEmpty } from "../lib/space-filter";
import { readerFiltered } from "../lib/list-filters";
import { usePackageIndexActions } from "../hooks/use-package-index-actions";
import { useSpaceLink } from "../hooks/use-current-space";
import { IntegrationSourceLabel } from "../components/integration-source-label";
import { useIntegrationListColumns } from "./integration-list-columns";
import { useStudioPath } from "../hooks/use-scope";

export function IntegrationsPage() {
  const { t } = useTranslation(["settings", "common"]);
  const orgName = useOrg().currentOrg?.name ?? "";
  const spanning = useSpansSpaces();
  // The server answers the active set of this space (or of each, spanning): the
  // index route every type page asks, not the management listing.
  const { data: active = [], isLoading, error } = usePackageList("integration", spanning);
  const connectionCount = useConnectionCounts();
  const linkInSpace = useSpaceLink();
  const studio = useStudioPath();
  const [view, setView] = useListView("integrations");
  const list = useListParams(["origin", "source", "space"]);
  const searchPlaceholder = useSearchPlaceholder(t("integrations.title"));
  const [creating, setCreating] = useState(false);
  const {
    canCreate,
    creation,
    importing,
    setImporting,
    createAction,
    actionsMenu,
    space: actsIn,
  } = usePackageIndexActions("integration", t("integrations.create"));
  // The wizard creates in one space and opens at its address (`/s/all` has no wizard).
  const wizardAddress = (spaceId: SpaceId) => studio("integrations/new/mcp", spaceId);

  const origins = list.values("origin", INTEGRATION_ORIGINS);
  const sources = list.values("source", INTEGRATION_SOURCES);
  const query = list.search;

  const space = useSpaceFilter("integrations", spanning);
  // The rows the space filter keeps, before the other filters.
  const { rows: inFilteredSpaces, hiddenCount } = space.narrow(
    active,
    (integration) => integration.space_ids,
  );
  const shown = filterIntegrations(inFilteredSpaces, { query, origins, sources });

  const allColumns = useIntegrationListColumns(connectionCount, spanning);
  const { columns, menu } = useColumnVisibility("integrations", allColumns);
  const filters: FilterSpec[] = [
    ...(space.filter ? [space.filter] : []),
    {
      id: "origin",
      label: t("integrations.filter.origin"),
      values: origins,
      onChange: list.setValues("origin"),
      options: [
        { value: "custom", label: t("catalogue.sourceOrg", { name: orgName }) },
        { value: "system", label: t("catalogue.sourceSystem") },
      ],
    },
    {
      id: "source",
      label: t("integrations.col.source"),
      values: sources,
      onChange: list.setValues("source"),
      options: INTEGRATION_SOURCES.map((source) => ({
        value: source,
        label: t(`integrations.source.${source}`),
      })),
    },
  ];
  const filtering = query.trim() !== "" || readerFiltered(filters);
  const empty = showsTeamEmpty({
    readerFiltered: filtering,
    hiddenCount,
  }) ? (
    <SpaceFilterEmpty
      message={t("common:spaceFilter.empty.integrations")}
      showAll={space.showAll}
    />
  ) : filtering ? (
    <NoMatchState message={t("integrations.empty.filtered")} onReset={list.reset} />
  ) : (
    <EmptyState
      icon={Boxes}
      compact
      message={spanning ? t("integrations.empty.across") : t("integrations.empty.space")}
      hint={spanning ? undefined : <SpaceLibraryHint type="integration" />}
    >
      <EmptyStateAction action={createAction} />
    </EmptyState>
  );

  return (
    <div>
      <PageHeader
        title={t("integrations.title")}
        variant="collection"
        breadcrumbs={[{ label: t("integrations.title") }]}
        wrapActions
        actions={actionsMenu}
      />

      <ListToolbar
        search={{ value: query, onChange: list.setSearch, placeholder: searchPlaceholder }}
        filters={filters}
        onReset={list.reset}
        columns={view === "table" ? menu : undefined}
        actions={<ListViewTabs view={view} onChange={setView} />}
      />

      {view === "table" ? (
        <DataTable
          tableId="integrations"
          label={t("integrations.tableLabel")}
          columns={columns}
          rows={shown}
          rowKey={(integration) => integration.id}
          rowHref={(integration) =>
            linkInSpace(studio(packageRest("integration", integration.id)), integration.space_ids)
          }
          rowLabel={(integration) => integration.name}
          isLoading={isLoading}
          failure={error}
          empty={empty}
        />
      ) : (
        <CardGrid
          items={shown}
          itemKey={(integration) => integration.id}
          renderCard={(integration) => (
            <PackageCard
              {...packageCardItem(integration, "integration")}
              showSpace={spanning}
              meta={
                <>
                  <IntegrationSourceLabel source={integration.source_kind} />
                  {/* An integration that binds no connection has no count to give. */}
                  {integration.authenticated && connectionCount && (
                    <>
                      <span aria-hidden>·</span>
                      <span className="shrink-0">
                        {t("connections.connectionCount", {
                          count: connectionCount(integration.id, integration.space_ids),
                        })}
                      </span>
                    </>
                  )}
                </>
              }
            />
          )}
          isLoading={isLoading}
          failure={error}
          empty={empty}
          placeholder={<PackageCardSkeleton meta="both" spaceName={spanning} />}
        />
      )}
      <ListFooter
        count={isLoading || error ? undefined : t("integrations.count", { count: shown.length })}
      />

      {/* The import, the creation and their chooser act in the space the actions act in. */}
      {isSpaceId(actsIn) && (
        <>
          {importing && canCreate && (
            <ImportModal type="integration" spaceId={actsIn} onClose={() => setImporting(false)} />
          )}
          {creation.isOpen && (
            <CreationHandoffModal
              resource="integration"
              spaceId={actsIn}
              onClose={creation.close}
              onFromUrl={() => creation.leave(wizardAddress(actsIn))}
              onManual={() => {
                creation.close();
                setCreating(true);
              }}
              onImport={() => {
                creation.close();
                setImporting(true);
              }}
              onChat={creation.openChat}
            />
          )}
          {creating && canCreate && (
            <CreatePackageModal
              type="integration"
              spaceId={actsIn}
              onClose={() => setCreating(false)}
            />
          )}
        </>
      )}
    </div>
  );
}
