// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { CheckCheck } from "lucide-react";
import { useUnreadRunCount, useMarkAllRunsRead } from "../hooks/use-run-reads";
import { PageHeader } from "../components/page-header";
import { NoMatchState, SpaceFilterEmpty } from "../components/page-states";
import { ListToolbar, type FilterSpec } from "../components/list-toolbar";
import { readerFiltered } from "../lib/list-filters";
import { useSearchPlaceholder } from "../lib/search-placeholder";
import { useListParams } from "../lib/list-params";
import { RunList } from "../components/run-list";
import { PageActionsMenu } from "../components/page-actions-menu";
import { useFirstRunsPage, type RunKindFilter } from "../hooks/use-paginated-runs";
import { useRunLevelFilter } from "../hooks/use-run-level-filter";
import { useRunModeFilter } from "../hooks/use-run-mode-filter";
import { useRunStatusFilter } from "../hooks/use-run-status-filter";
import { useRunFacets } from "../hooks/use-run-facets";
import { useAgentFilter } from "../hooks/use-agent-filter";
import { useAdmittingSpaces, useSpansSpaces } from "../hooks/use-spans-spaces";
import { useSpaceFilter } from "../hooks/use-space-filter";
import { showsTeamEmpty } from "../lib/space-filter";

/**
 * Filters live in the URL (a filtered list is a link). Kind takes one value on the wire: squaring
 * that with its checkboxes is this file's job, so a tick means a tick on every menu.
 */
const KINDS = ["package", "inline"] as const;

/** The query parameters this screen filters on, and nothing else. */
const FILTER_PARAMS = [
  "level",
  "mode",
  "user",
  "agent",
  "kind",
  "status",
  "period",
  "read",
  "q",
  "space",
] as const;

/** `?status=failed,timeout` — the wire shape the endpoint takes. */
export function RunsPage() {
  const { t } = useTranslation(["agents", "common"]);
  const spanning = useSpansSpaces();
  const runSpaces = useAdmittingSpaces("runs");
  const spaceFilter = useSpaceFilter("runs", spanning);
  // « Tout marquer comme lu » marks what the list shows: the working space, or each space
  // admitting the list that the space filter keeps.
  const { spaceIds } = spaceFilter;
  const teamPreset = spaceFilter.mode === "team";
  const shownSpaces = spaceIds ? runSpaces.filter((s) => spaceIds.includes(s.id)) : runSpaces;
  const list = useListParams(FILTER_PARAMS);
  const levels = useRunLevelFilter(list, "root");
  const mode = useRunModeFilter(list);
  // The lines of personal spaces, which the team default hides. A disabled query keeps serving its
  // cached `data`: gate the figure on `teamPreset`, not just the fetch.
  const hiddenPage = useFirstRunsPage({
    spanning: true,
    spaces: { spaceKind: "personal" },
    level: levels.level,
    limit: 1,
    enabled: teamPreset,
  });
  const hiddenCount = teamPreset ? (hiddenPage.data?.total ?? 0) : 0;
  const unreadCount = useUnreadRunCount({ spanning, spaces: spaceFilter.runs });
  const markAllRead = useMarkAllRunsRead();
  const searchPlaceholder = useSearchPlaceholder(t("common:nav.runs"));

  const kinds = list.values("kind", KINDS);
  const { statuses, filter: statusFilter } = useRunStatusFilter(list);
  const facets = useRunFacets(list, spanning ? shownSpaces : null);
  const agentFilter = useAgentFilter(list, { label: t("runs.filterAgent"), spanning });
  const search = list.search;

  const filters: FilterSpec[] = [
    ...(spaceFilter.filter ? [spaceFilter.filter] : []),
    ...(agentFilter.filter ? [agentFilter.filter] : []),
    {
      id: "kind",
      label: t("runs.filterKind"),
      values: kinds,
      options: [
        { value: "package", label: t("common:nav.agents") },
        { value: "inline", label: t("runs.inlineBadge") },
      ],
      onChange: list.setValues("kind"),
    },
    statusFilter,
    levels.filter,
    mode.filter,
    ...facets.filters,
  ];

  // The endpoint takes ONE kind, so "both ticked" is "no kind parameter"; the ticks themselves
  // stay as ticked.
  const kind: RunKindFilter | undefined = kinds.length === 1 ? kinds[0] : undefined;
  const filtered = Boolean(search) || readerFiltered(filters);
  const teamEmpty = showsTeamEmpty({
    readerFiltered: filtered,
    hiddenCount,
  });

  return (
    <div>
      <PageHeader
        title={t("runs.title")}
        variant="collection"
        breadcrumbs={[{ label: t("runs.title") }]}
        actions={
          <PageActionsMenu
            actions={[
              {
                id: "mark-all-read",
                label: t("common:notifications.markAllRead"),
                icon: CheckCheck,
                onSelect: () => markAllRead.mutate(spanning ? shownSpaces.map((s) => s.id) : null),
                disabled: markAllRead.isPending || !unreadCount,
              },
            ]}
          />
        }
      />

      <RunList
        user={facets.user}
        agent={agentFilter.agent}
        kind={kind}
        status={statuses}
        period={facets.period}
        unread={facets.unread}
        spanning={spanning}
        spaces={spaceFilter.runs}
        levels={levels}
        inConversation={mode.inConversation}
        search={search}
        toolbar={({ columns }) => (
          <ListToolbar
            search={{
              value: search,
              onChange: list.setSearch,
              placeholder: searchPlaceholder,
            }}
            filters={filters}
            onReset={list.reset}
            columns={columns}
          />
        )}
        // A filtered list that finds nothing ran out of matches: the way out is the filter. When
        // only the space filter narrows, the way out is every space.
        emptyState={
          teamEmpty ? (
            <SpaceFilterEmpty
              message={t("common:spaceFilter.empty.runs")}
              showAll={spaceFilter.showAll}
            />
          ) : filtered ? (
            <NoMatchState message={t("runs.emptyFiltered")} onReset={list.reset} />
          ) : undefined
        }
      />
    </div>
  );
}
