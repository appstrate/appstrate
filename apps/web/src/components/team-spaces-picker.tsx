// SPDX-License-Identifier: Apache-2.0

import { useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Input } from "@appstrate/ui/components/input";
import { CheckboxField } from "./app-ui/checkbox-field";
import { SpaceName, type SpaceListed } from "./space-name";
import { spaceLabel } from "../lib/space-label";

/**
 * A team space as a caller knows it: listed (drawn with its tile), or only by name, for a space
 * the reader's listing cannot resolve (another organization's).
 */
export type TeamSpace = SpaceListed | { id: string; name: string };

export interface TeamSpaceRow {
  space: TeamSpace;
  checked: boolean;
  /** This row alone cannot be changed (a space the reader may not act in). */
  disabled?: boolean;
  /** Follows the name (« ici »). */
  marker?: ReactNode;
  /** A line under the name: the state the tick leaves. */
  description?: ReactNode;
  /** A control at the end of the row. */
  action?: ReactNode;
}

/** From this many rows on, a search field filters them. */
const SEARCH_FROM = 8;

const isListed = (space: TeamSpace): space is SpaceListed => "personal" in space;

/**
 * Which team spaces get something: every one, current and future, or the ticked ones. Controlled
 * and server-agnostic: the caller owns the state and writes each change. The « all » control shows
 * only when the caller passes `onAllChange`; while « all » is on, `allSummary` stands for the list.
 */
export function TeamSpacesPicker({
  rows,
  onToggle,
  all,
  onAllChange,
  allSummary,
  disabled = false,
  testId,
}: {
  rows: readonly TeamSpaceRow[];
  onToggle: (spaceId: string, checked: boolean) => void;
  all: boolean;
  onAllChange?: (all: boolean) => void;
  allSummary: ReactNode;
  disabled?: boolean;
  /** Prefixes the rows' test ids (`<testId>-<spaceId>`) and the « all » control's (`<testId>-all`). */
  testId: string;
}) {
  const { t } = useTranslation("settings");
  const idPrefix = useId();
  const [query, setQuery] = useState("");
  const labelOf = (space: TeamSpace) => (isListed(space) ? spaceLabel(space, t) : space.name);
  const needle = query.trim().toLocaleLowerCase();
  const shown = needle
    ? rows.filter((row) => labelOf(row.space).toLocaleLowerCase().includes(needle))
    : rows;

  return (
    <div className="flex flex-col gap-3">
      {onAllChange && (
        <CheckboxField
          id={`${idPrefix}-all`}
          checked={all}
          disabled={disabled}
          onCheckedChange={(checked) => onAllChange(checked === true)}
          label={t("teamSpaces.all")}
          description={t("teamSpaces.allHelp")}
          data-testid={`${testId}-all`}
        />
      )}
      {all ? (
        <p className="text-muted-foreground text-xs">{allSummary}</p>
      ) : (
        <div className="flex flex-col gap-2">
          {rows.length >= SEARCH_FROM && (
            <Input
              type="search"
              className="h-8"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("teamSpaces.search")}
              aria-label={t("teamSpaces.search")}
            />
          )}
          {shown.length === 0 ? (
            <p className="text-muted-foreground text-sm">{t("viewAs.noSpace")}</p>
          ) : (
            <ul className="divide-border max-h-[min(15rem,30svh)] divide-y overflow-y-auto rounded-lg border">
              {shown.map((row) => (
                <li
                  key={row.space.id}
                  className="flex items-start justify-between gap-2 px-3 py-2.5"
                >
                  <CheckboxField
                    id={`${idPrefix}-${row.space.id}`}
                    className="min-w-0"
                    checked={row.checked}
                    disabled={disabled || row.disabled}
                    onCheckedChange={(checked) => onToggle(row.space.id, checked === true)}
                    data-testid={`${testId}-${row.space.id}`}
                    label={
                      isListed(row.space) ? (
                        <SpaceName space={row.space} size="md">
                          {row.marker}
                        </SpaceName>
                      ) : (
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="truncate">{row.space.name}</span>
                          {row.marker}
                        </span>
                      )
                    }
                    description={row.description}
                  />
                  {row.action}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
