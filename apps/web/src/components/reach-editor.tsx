// SPDX-License-Identifier: Apache-2.0

/**
 * The one editor of « where does this reach »: the team spaces in three modes, the way a drive
 * shares a file: its own (« Vous uniquement », « Studio uniquement »), « Toute l'organisation »
 * (the team axis) or « Espaces choisis », whose list shows under that mode alone, the subject's
 * owner space first when it has one. A package's
 * audience, an OAuth client's access and a connection's sharing each hand it their own data,
 * permissions and sentences; it reports and owns no state of theirs.
 */

import { useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@appstrate/ui/cn";
import { Input } from "@appstrate/ui/components/input";
import { RadioGroup, RadioGroupItem } from "@appstrate/ui/components/radio-group";
import { CheckboxField } from "./app-ui/checkbox-field";
import { TextSkeleton } from "./loading-skeletons";
import { SpaceName, SpaceTile, SpaceTileStack, type SpaceListed } from "./space-name";
import { spaceLabel } from "../lib/space-label";
import { isListedSpace, type TeamSpace } from "../lib/team-space";
import type { ReachMode } from "../lib/reach-axes";

/** One space of a list. */
interface ReachRow {
  space: TeamSpace;
  checked: boolean;
  /** This row alone cannot be changed (a space the reader may not act in). */
  disabled?: boolean;
  /** The subject's owner space: « Espace propriétaire » under the name, kept by the search. */
  owner?: boolean;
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
   * a team space beyond its own. `blocked`: the reader cannot take it there, and why. `space`: the
   * own space, its tile before the label when listed.
   */
  own?: { label: string; help?: string; blocked?: string; space?: TeamSpace };
  /** What « Toute l'organisation » means for this subject, one sentence. */
  allHelp: string;
  /** Under « Toute l'organisation » once it stands: what it leaves aside (spaces switched off). */
  allDetail?: ReactNode;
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
  /**
   * Prefixes the rows' test ids (`<testId>-<spaceId>`), the modes' (`<testId>-axis`, `-own`,
   * `-all`, `-chosen`), the search field's (`-search`) and the empty sentence's (`-empty`).
   */
  testId: string;
}

/** From this many rows on, a search field filters them. */
const SEARCH_FROM = 8;

/** The tiles under « Toute l'organisation » before the rest is counted. */
const ALL_TILES = 5;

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

export function ReachEditor({
  team: { modes, rows, onToggle, loading = false, disabled = false, note, testId },
}: {
  team: ReachTeam;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const [query, setQuery] = useState("");
  // « Espaces choisis » picked with nothing ticked yet, or after the last tick went: the access
  // still stands as `own`, the list stays open. A subject with no reach of its own is never there.
  const [picked, setPicked] = useState(modes?.value === "chosen");
  const mode = modes && (modes.value === "own" && (picked || !modes.own) ? "chosen" : modes.value);
  const listed = !mode || mode === "chosen";
  const needle = listed ? query.trim().toLocaleLowerCase() : "";
  // Listed, the owner row stays whatever the query: the subject always reaches it.
  const shown = listed
    ? rows.filter(
        (row) =>
          row.owner || !needle || spaceLabel(row.space, t).toLocaleLowerCase().includes(needle),
      )
    : [];
  const empty = listed && (needle ? shown.every((row) => row.owner) : shown.length === 0);
  const list = shown.length > 0 && (
    <ul
      aria-label={t("reach.mode.chosen")}
      className="divide-border max-h-[min(15rem,30svh)] divide-y overflow-y-auto rounded-lg border"
    >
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
              // What « Toute l'organisation » covers: the team spaces listed, whatever the mode.
              allSpaces={rows
                .map((row) => row.space)
                .filter(isListedSpace)
                .filter((space) => !space.personal)}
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

/** The three modes as one radio; each option says what it means under its name. */
function ModeChoice({
  modes,
  mode,
  allSpaces,
  disabled,
  testId,
  onPick,
}: {
  modes: ReachModes;
  mode: ReachMode;
  allSpaces: readonly SpaceListed[];
  disabled: boolean;
  testId: string;
  onPick: (mode: ReachMode) => void;
}) {
  const { t } = useTranslation("settings");
  const idPrefix = useId();
  const { own, allHelp, allDetail, allLocked = false, value } = modes;
  const options: {
    mode: ReachMode;
    label: string;
    /** Before the label. */
    tile?: ReactNode;
    help?: string;
    /** Under the label. */
    tiles?: ReactNode;
    detail?: ReactNode;
    off: boolean;
  }[] = [
    ...(own
      ? [
          {
            mode: "own" as const,
            label: own.label,
            tile: own.space && isListedSpace(own.space) && <SpaceTile space={own.space} />,
            help: own.blocked ?? own.help,
            // Leaving « Toute l'organisation » takes the right to move it.
            off: !!own.blocked || (allLocked && value === "all"),
          },
        ]
      : []),
    {
      mode: "all",
      label: t("reach.mode.all"),
      tiles: allSpaces.length > 0 && (
        <span className="flex" data-testid={`${testId}-all-spaces`}>
          <SpaceTileStack spaces={allSpaces} max={ALL_TILES} />
        </span>
      ),
      help: allHelp,
      detail: mode === "all" ? allDetail : undefined,
      off: allLocked && value !== "all",
    },
    { mode: "chosen", label: t("reach.mode.chosen"), off: allLocked && value === "all" },
  ];
  const locked = disabled || !modes.onChange;
  return (
    <RadioGroup
      aria-label={t("reach.team.title")}
      className="flex flex-col gap-2"
      value={mode}
      onValueChange={(next) => onPick(next as ReachMode)}
      disabled={locked}
      data-testid={`${testId}-axis`}
    >
      {options.map((option) => {
        const off = locked || option.off;
        return (
          <div key={option.mode} className="flex items-start gap-2">
            <RadioGroupItem
              id={`${idPrefix}-${option.mode}`}
              value={option.mode}
              disabled={option.off}
              className="mt-0.5"
              data-testid={`${testId}-${option.mode}`}
            />
            <label
              htmlFor={`${idPrefix}-${option.mode}`}
              className={cn(
                "grid gap-1 leading-none",
                off ? "cursor-not-allowed opacity-70" : "cursor-pointer",
              )}
            >
              <span className="flex items-center gap-1.5 text-sm font-medium">
                {option.tile}
                {option.label}
              </span>
              {option.tiles}
              {option.help && <span className="text-muted-foreground text-xs">{option.help}</span>}
              {option.detail}
            </label>
          </div>
        );
      })}
    </RadioGroup>
  );
}
