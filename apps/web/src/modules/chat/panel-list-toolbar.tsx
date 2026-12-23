// SPDX-License-Identifier: Apache-2.0

import { useId, type ReactElement, type ReactNode } from "react";
import { SearchIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { groupByDate, SESSION_GROUP_LABEL_KEY } from "@appstrate/module-chat/session-groups";
import { cn } from "@appstrate/ui/cn";
import { useNowTick } from "@appstrate/ui/use-now-tick";
import { Input } from "@appstrate/ui/components/input";
import { ToggleGroup, ToggleGroupItem } from "@appstrate/ui/components/toggle-group";
import { KeysetListFooter, SEARCH_MAX_LENGTH } from "../../components/list-toolbar";

/** Past this many rows a tab's list has its toolbar and its groups; under it, its rows alone. */
export const LARGE_LIST = 10;

/**
 * Search and filter over one of the panel's large lists, stuck at the top while it scrolls. Drawn as
 * a sibling of the list, before it: {@link PanelGroupHeading} sticks right under it.
 */
export function PanelListToolbar<F extends string>({
  search,
  onSearchChange,
  searchLabel,
  filter,
  onFilterChange,
  filters,
}: {
  search: string;
  onSearchChange: (search: string) => void;
  searchLabel: string;
  filter: F;
  onFilterChange: (filter: F) => void;
  filters: readonly { value: F; label: string }[];
}): ReactElement {
  const { t } = useTranslation("common");
  return (
    <div
      data-slot="panel-list-toolbar"
      className="bg-card desktop-pointer:h-22 desktop-pointer:gap-2 sticky top-0 z-20 flex h-27 shrink-0 flex-col justify-center gap-1 px-4"
    >
      <div className="relative">
        <SearchIcon
          aria-hidden="true"
          className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2"
        />
        <Input
          type="search"
          value={search}
          placeholder={searchLabel}
          aria-label={searchLabel}
          maxLength={SEARCH_MAX_LENGTH}
          onChange={(event) => onSearchChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || search === "") return;
            // Empties the field, without closing the phone's sheet around it.
            event.preventDefault();
            event.stopPropagation();
            onSearchChange("");
          }}
          className="desktop-pointer:h-8 h-11 pl-9 focus-visible:ring-offset-0"
        />
      </div>
      <ToggleGroup<F>
        aria-label={t("toolbar.filters")}
        className="-mx-1 justify-start overflow-x-auto px-1"
        value={[filter]}
        onValueChange={([next]) => next && onFilterChange(next)}
      >
        {filters.map(({ value, label }) => (
          <ToggleGroupItem
            key={value}
            value={value}
            size="sm"
            className="desktop-pointer:h-7 data-pressed:bg-primary data-pressed:text-primary-foreground h-11 shrink-0 rounded-full px-3 focus-visible:ring-offset-0 focus-visible:ring-inset"
          >
            {label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    </div>
  );
}

/** A group's heading, on one line, in view while its rows scroll: under the list's toolbar if it has one. */
export function PanelGroupHeading({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <h3
      id={id}
      className={cn(
        "bg-card text-muted-foreground sticky top-0 z-10 truncate px-4 pt-3 pb-1 text-xs font-medium",
        "in-[:has(>[data-slot=panel-list-toolbar])]:desktop-pointer:top-22 in-[:has(>[data-slot=panel-list-toolbar])]:top-27",
      )}
    >
      {children}
    </h3>
  );
}

/** A large list's rows under their dates, the latest first; those `first` holds in a group before them. */
export function PanelGroups<T>({
  rows,
  dateOf,
  first,
  children,
}: {
  rows: readonly T[];
  dateOf: (row: T) => string;
  first?: { label: string; holds: (row: T) => boolean };
  children: (row: T) => ReactNode;
}) {
  const { t } = useTranslation("chat");
  const listId = useId();
  const now = useNowTick();
  const held = first ? rows.filter(first.holds) : [];
  const groups = [
    ...(first && held.length > 0 ? [{ key: "first", label: first.label, rows: held }] : []),
    ...groupByDate(
      rows.filter((row) => !first?.holds(row)),
      dateOf,
      new Date(now),
    ).map(({ key, rows: dated }) => ({ key, label: t(SESSION_GROUP_LABEL_KEY[key]), rows: dated })),
  ];
  return groups.map((group) => (
    <section key={group.key} aria-labelledby={`${listId}-${group.key}`}>
      <PanelGroupHeading id={`${listId}-${group.key}`}>{group.label}</PanelGroupHeading>
      {group.rows.map(children)}
    </section>
  ));
}

/** What is loaded of a list of several pages, and the rest to ask for; nothing under a single one. */
export function PanelListFooter({
  query,
  ...props
}: Pick<Parameters<typeof KeysetListFooter>[0], "loaded" | "total"> & {
  query: Parameters<typeof KeysetListFooter>[0]["query"] & {
    data: { pages: readonly unknown[] } | undefined;
  };
}) {
  if (!query.hasNextPage && (query.data?.pages.length ?? 0) < 2) return null;
  return (
    <div className="desktop-pointer:[&_button]:h-8 px-4 pb-2 [&_button]:h-11">
      <KeysetListFooter query={query} {...props} />
    </div>
  );
}
