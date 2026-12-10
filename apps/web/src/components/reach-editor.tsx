// SPDX-License-Identifier: Apache-2.0

/**
 * The one editor of « where does this reach »: the team spaces in three modes, picked in one
 * select, the way a drive shares a file: its own (« Vous uniquement », « Propriétaire
 * uniquement »), « Toute l'organisation » (the team axis) or « Espaces choisis ». The list shows
 * under « Espaces choisis », and under « Toute l'organisation » too, where the caller ticks and
 * locks what the axis covers; under its own reach only the rows always listed (the owner). A row
 * may carry a control at its end (a switch), under a column header the caller names. A package's
 * audience, an OAuth client's access and a connection's sharing each hand it their own data,
 * permissions and sentences; it reports and owns no state of theirs.
 */

import { useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@appstrate/ui/cn";
import { Input } from "@appstrate/ui/components/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@appstrate/ui/components/select";
import { CheckboxField } from "./app-ui/checkbox-field";
import { TextSkeleton } from "./loading-skeletons";
import { SpaceName } from "./space-name";
import { spaceLabel } from "../lib/space-label";
import { isListedSpace, type TeamSpace } from "../lib/team-space";
import type { ReachMode } from "../lib/reach-axes";

/** One space of a list. */
interface ReachRow {
  space: TeamSpace;
  checked: boolean;
  /** This row alone cannot be changed (a space the reader may not act in). */
  disabled?: boolean;
  /** The subject's owner space: « Espace propriétaire » under the name, listed in every mode and kept by the search. */
  owner?: boolean;
  /** Listed in every mode and kept by the search, like the owner (a previous owner kept in place). */
  pinned?: boolean;
  /** Follows the name (« Ici »). */
  marker?: ReactNode;
  /** Under the name, each child one line. */
  description?: ReactNode;
  /** A control at the end of the row. */
  action?: ReactNode;
}

interface ReachModes {
  /** Where the access stands; « Espaces choisis » with nothing ticked yet stands as `own`. */
  value: ReachMode;
  /** Absent for a reader who may change none of them: they only show where the access stands. */
  onChange?: (mode: ReachMode) => void;
  /**
   * The subject's own reach (« Vous uniquement », « Studio uniquement »); absent when it must reach
   * a team space beyond its own. `blocked`: the reader cannot take it there, and why.
   */
  own?: { label: string; help?: string; blocked?: string };
  /** What « Toute l'organisation » means for this subject, one sentence. */
  allHelp: string;
  /** The reader may not turn « Toute l'organisation » on or off: it stays where it stands. */
  allLocked?: boolean;
}

interface ReachTeam {
  /** Absent: the list alone, a subject whose access the editor does not choose. */
  modes?: ReachModes;
  /** Under « Toute l'organisation » the caller ticks and locks what it covers. */
  rows: readonly ReachRow[];
  onToggle: (spaceId: string, checked: boolean) => void;
  /** The spaces are still being read: the list is a skeleton, never an empty text. */
  loading?: boolean;
  disabled?: boolean;
  /** Under the modes (a warning). */
  note?: ReactNode;
  /** A header over the list naming its two columns: the tick and the rows' `action`. */
  columns?: { tick: string; action: string };
  /**
   * Prefixes the rows' test ids (`<testId>-<spaceId>`), the modes' (`<testId>-axis`, `-own`,
   * `-all`, `-chosen`), the search field's (`-search`) and the empty sentence's (`-empty`).
   */
  testId: string;
}

/** From this many rows on, a search field filters them. */
const SEARCH_FROM = 8;

/** One row of a list; without `onToggle` its checkbox only shows where it stands. */
function ReachRowItem({
  row,
  testId,
  disabled = false,
  onToggle,
}: {
  row: ReachRow;
  testId: string;
  disabled?: boolean;
  onToggle?: (checked: boolean) => void;
}) {
  const { t } = useTranslation("settings");
  const id = useId();
  const lines = (row.owner || row.description) && (
    <span className="grid gap-1">
      {row.owner && <span>{t("reach.owner")}</span>}
      {row.description}
    </span>
  );
  return (
    <li className="flex items-start justify-between gap-2 px-3 py-2.5">
      <CheckboxField
        id={id}
        className="min-w-0"
        checked={row.checked}
        disabled={disabled || row.disabled || !onToggle}
        onCheckedChange={(checked) => onToggle?.(checked === true)}
        data-testid={testId}
        label={
          isListedSpace(row.space) ? (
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
        description={lines || undefined}
      />
      {row.action}
    </li>
  );
}

/** A row listed whatever the mode and the search. */
const pinnedRow = (row: ReachRow) => !!(row.owner || row.pinned);

export function ReachEditor({
  team: { modes, rows, onToggle, loading = false, disabled = false, note, columns, testId },
}: {
  team: ReachTeam;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const [query, setQuery] = useState("");
  // « Espaces choisis » picked with nothing ticked yet, or after the last tick went: the access
  // still stands as `own`, the list stays open. A subject with no reach of its own is never there.
  const [picked, setPicked] = useState(modes?.value === "chosen");
  const mode = modes && (modes.value === "own" && (picked || !modes.own) ? "chosen" : modes.value);
  // Under its own reach the list is the rows always listed alone.
  const listed = mode !== "own";
  const needle = listed ? query.trim().toLocaleLowerCase() : "";
  // The owner row stays whatever the query: the subject always reaches it.
  const shown = rows.filter(
    (row) =>
      pinnedRow(row) ||
      (listed && (!needle || spaceLabel(row.space, t).toLocaleLowerCase().includes(needle))),
  );
  const empty = listed && (needle ? shown.every(pinnedRow) : shown.length === 0);
  const list = shown.length > 0 && (
    <ul
      aria-label={t("reach.team.list")}
      className="divide-border max-h-[min(18rem,36svh)] divide-y overflow-y-auto rounded-lg border"
    >
      {columns && (
        <li
          aria-hidden
          className="bg-muted/40 text-muted-foreground sticky top-0 z-10 flex justify-between gap-2 px-3 py-1.5 text-xs font-medium backdrop-blur"
        >
          <span>{columns.tick}</span>
          <span>{columns.action}</span>
        </li>
      )}
      {shown.map((row) => (
        <ReachRowItem
          key={row.space.id}
          row={row}
          testId={`${testId}-${row.space.id}`}
          disabled={disabled}
          onToggle={(checked) => {
            setPicked(true);
            onToggle(row.space.id, checked);
          }}
        />
      ))}
    </ul>
  );

  return (
    <>
      <section className="flex flex-col gap-2">
        <div className="flex flex-col gap-3">
          {modes && mode && (
            <ModeChoice
              modes={modes}
              mode={mode}
              disabled={disabled}
              testId={testId}
              onPick={(next) => {
                setPicked(next === "chosen");
                if (next !== mode) modes.onChange?.(next);
              }}
            />
          )}
          <div className="flex flex-col gap-2">
            {listed && rows.length >= SEARCH_FROM && (
              <Input
                type="search"
                className="h-8"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("reach.team.search")}
                aria-label={t("reach.team.search")}
                data-testid={`${testId}-search`}
              />
            )}
            {loading ? (
              <TextSkeleton lines={3} />
            ) : (
              <>
                {list}
                {empty && (
                  <p className="text-muted-foreground text-sm" data-testid={`${testId}-empty`}>
                    {needle ? t("toolbar.noResults", { ns: "common" }) : t("reach.team.none")}
                  </p>
                )}
              </>
            )}
          </div>
        </div>
      </section>
      {note}
    </>
  );
}

/** The three modes as one select; the chosen one's sentence under it. */
function ModeChoice({
  modes,
  mode,
  disabled,
  testId,
  onPick,
}: {
  modes: ReachModes;
  mode: ReachMode;
  disabled: boolean;
  testId: string;
  onPick: (mode: ReachMode) => void;
}) {
  const { t } = useTranslation("settings");
  const { own, allHelp, allLocked = false, value } = modes;
  const options: { mode: ReachMode; label: string; help?: string; off: boolean }[] = [
    ...(own
      ? [
          {
            mode: "own" as const,
            label: own.label,
            help: own.blocked ?? own.help,
            // Leaving « Toute l'organisation » takes the right to move it.
            off: !!own.blocked || (allLocked && value === "all"),
          },
        ]
      : []),
    { mode: "all", label: t("reach.mode.all"), help: allHelp, off: allLocked && value !== "all" },
    {
      mode: "chosen",
      label: t("reach.mode.chosen"),
      help: t("reach.mode.chosenHelp"),
      off: allLocked && value === "all",
    },
  ];
  const locked = disabled || !modes.onChange;
  const current = options.find((option) => option.mode === mode);
  return (
    <div className="flex flex-col gap-1.5">
      <Select<ReachMode>
        value={mode}
        onValueChange={onPick}
        disabled={locked}
        items={options.map((option) => ({ value: option.mode, label: option.label }))}
        // The root renders no element: this id is the SSR walker's handle on value and onValueChange.
        {...{ "data-testid": `${testId}-axis` }}
      >
        <SelectTrigger
          aria-label={t("reach.team.title")}
          className={cn("h-9", locked ? "cursor-not-allowed" : "cursor-pointer")}
          data-testid={`${testId}-axis-trigger`}
          data-value={mode}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem
              key={option.mode}
              value={option.mode}
              label={option.label}
              disabled={option.off}
              data-testid={`${testId}-${option.mode}`}
            >
              <span className="grid gap-0.5">
                <span>{option.label}</span>
                {option.help && (
                  <span className="text-muted-foreground text-xs">{option.help}</span>
                )}
              </span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {current?.help && (
        <p className="text-muted-foreground text-xs" data-testid={`${testId}-help`}>
          {current.help}
        </p>
      )}
      {/* A disabled item cannot be focused: why the owner's reach is out of reach stays in view. */}
      {mode !== "own" && own?.blocked && (
        <p className="text-muted-foreground text-xs" data-testid={`${testId}-own-blocked`}>
          {own.blocked}
        </p>
      )}
    </div>
  );
}
