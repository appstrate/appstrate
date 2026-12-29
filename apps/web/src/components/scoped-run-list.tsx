// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { RunList } from "./run-list";
import { ListToolbar, type FilterSpec } from "./list-toolbar";
import { NoMatchState } from "./page-states";
import { useLocalListParams, type ListState } from "../lib/list-params";
import { useRunLevelFilter } from "../hooks/use-run-level-filter";
import { useRunModeFilter } from "../hooks/use-run-mode-filter";
import { useRunStatusFilter } from "../hooks/use-run-status-filter";
import { useSearchPlaceholder } from "../lib/search-placeholder";
import { useAdmittingSpaces, useSpansSpaces } from "../hooks/use-spans-spaces";
import { useRunFacets } from "../hooks/use-run-facets";
import { readerFiltered } from "../lib/list-filters";

type RunScope = { packageId: string } | { scheduleId: string };

/**
 * The runs of one agent or one schedule, in a detail panel: the same columns,
 * page size and count as the runs page, with search and status filter held by
 * the panel itself. A filtered list that finds nothing offers to clear the
 * filters rather than the panel's own empty state. An agent's list starts on every level: a sub-run
 * of the agent is one of its runs. A schedule's list offers only status and search, and its runs are
 * roots.
 * `conversations`: an agent's conversations alone, the reader's own at first, each under its name.
 * In « Tous les espaces » an agent's runs are those of every space the reader reaches, each row
 * naming its space, as on the runs page; a schedule's stay its space's.
 */
export function ScopedRunList({
  scope,
  list: panelList,
  banner,
  emptyState,
  withMessages = false,
  conversations = false,
}: {
  scope: RunScope;
  list?: ListState;
  /** Row above the first page, and above `emptyState`; shown only while nothing is filtered. */
  banner?: ReactNode;
  /** The panel's empty state when nothing is filtered. */
  emptyState: ReactNode;
  /** The agent answers in the reader's chat: the list offers those messages. */
  withMessages?: boolean;
  conversations?: boolean;
}) {
  const { t } = useTranslation(["agents", "common"]);
  const local = useLocalListParams();
  const list = panelList ?? local;
  const { statuses, filter: statusFilter } = useRunStatusFilter(list);
  const searchPlaceholder = useSearchPlaceholder(
    t(conversations ? "detail.tabConversations" : "common:nav.runs"),
  );
  const spanning = useSpansSpaces();
  const runSpaces = useAdmittingSpaces("runs");
  const ofAgent = "packageId" in scope;
  const facets = useRunFacets(list, spanning ? runSpaces : null, {
    withMessages,
    ownFirst: conversations,
  });
  const levels = useRunLevelFilter(list, "all");
  const mode = useRunModeFilter(list);
  const filters: FilterSpec[] = ofAgent
    ? [statusFilter, levels.filter, ...(conversations ? [] : [mode.filter]), ...facets.filters]
    : [statusFilter];
  const filtered = !!list.search || readerFiltered(filters);

  return (
    <RunList
      {...scope}
      spanning={spanning}
      conversations={conversations}
      status={statuses}
      search={list.search}
      {...(ofAgent && {
        user: facets.user,
        period: facets.period,
        unread: facets.unread,
        awaitingAnswer: facets.awaitingAnswer,
        messages: facets.messages,
        levels,
        inConversation: conversations || mode.inConversation,
      })}
      toolbar={({ columns }) => (
        <ListToolbar
          columns={columns}
          search={{
            value: list.search,
            onChange: list.setSearch,
            placeholder: searchPlaceholder,
          }}
          filters={filters}
          onReset={list.reset}
        />
      )}
      banner={filtered ? null : banner}
      emptyState={
        filtered ? (
          <NoMatchState message={t("runs.emptyFiltered")} onReset={list.reset} />
        ) : (
          <>
            {banner}
            {emptyState}
          </>
        )
      }
    />
  );
}
