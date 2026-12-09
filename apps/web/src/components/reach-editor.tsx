// SPDX-License-Identifier: Apache-2.0

/**
 * The one editor of « where does this reach »: the personal-spaces axis (for a subject that has
 * one), one checkbox, then the team spaces in three modes, the way a drive shares a file: its own
 * (« Vous uniquement », « Studio uniquement »), « Toute l'organisation » (the team axis) or
 * « Espaces choisis », whose list shows under that mode alone. The subject's owner space, when it
 * has one, is a row of its section, first, whatever the mode. A package's audience, an OAuth
 * client's access and a connection's sharing each hand it their own data, permissions and
 * sentences; it reports and owns no state of theirs.
 */

import { useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@appstrate/ui/cn";
import { Checkbox } from "@appstrate/ui/components/checkbox";
import { Input } from "@appstrate/ui/components/input";
import { RadioGroup, RadioGroupItem } from "@appstrate/ui/components/radio-group";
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
  /** The subject's owner space: « Espace propriétaire » under the name, kept by the search. */
  owner?: boolean;
  /** Follows the name (« Ici »). */
  marker?: ReactNode;
  /** Under the name, each child one line. */
  description?: ReactNode;
  /** A control at the end of the row. */
  action?: ReactNode;
}

interface ReachPersonal {
  title?: string;
  /** Every personal space is reached. */
  value: boolean;
  /** Absent for a reader who may not change the axis: it then only shows where it stands. */
  onChange?: (all: boolean) => void;
  /** The checkbox's name. */
  label: string;
  /** The sentence about what ticking means. */
  help?: ReactNode;
  /** Under the axis (a warning). */
  note?: ReactNode;
  /** The checkbox's test id. */
  testId: string;
  /** The axis cannot be changed, and why: disabled, with the reason under the label. */
  blocked?: { reason: string };
  /** The subject's personal owner space, under the axis whatever it stands at; read-only. */
  owner?: ReachRow;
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
  /** The list stays under « Toute l'organisation »: each space there keeps a switch of its own. */
  rowsUnderAll?: boolean;
}

interface ReachTeam {
  title?: string;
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

export function ReachEditor({ personal, team }: { personal?: ReachPersonal; team: ReachTeam }) {
  return (
    <>
      {personal && <PersonalAxis {...personal} />}
      <TeamAxis {...team} />
    </>
  );
}

function PersonalAxis({
  title,
  value,
  onChange,
  label,
  help,
  note,
  testId,
  blocked,
  owner,
}: ReachPersonal) {
  const id = useId();
  const helpId = useId();
  const reasonId = useId();
  const described = [help ? helpId : null, blocked ? reasonId : null].filter(Boolean).join(" ");
  const disabled = !onChange || !!blocked;
  return (
    <>
      <section className="flex flex-col gap-2">
        {title && <h3 className="text-sm font-medium">{title}</h3>}
        <div className="flex items-start gap-2">
          <Checkbox
            id={id}
            className="mt-0.5"
            checked={value}
            disabled={disabled}
            onCheckedChange={(checked) => onChange?.(checked === true)}
            aria-describedby={described || undefined}
            data-testid={testId}
          />
          <div className="grid gap-1 leading-none">
            <label
              htmlFor={id}
              className={cn(
                "text-sm font-medium",
                disabled ? "cursor-not-allowed opacity-70" : "cursor-pointer",
              )}
            >
              {label}
            </label>
            {help && (
              <p id={helpId} className="text-muted-foreground text-xs">
                {help}
              </p>
            )}
            {blocked && (
              <p id={reasonId} className="text-muted-foreground text-xs">
                {blocked.reason}
              </p>
            )}
          </div>
        </div>
        {owner && (
          <ul className="rounded-lg border">
            <ReachRowItem row={owner} testId={`${testId}-${owner.space.id}`} />
          </ul>
        )}
      </section>
      {note}
    </>
  );
}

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

function TeamAxis({
  title,
  modes,
  rows,
  onToggle,
  loading = false,
  disabled = false,
  note,
  testId,
}: ReachTeam) {
  const { t } = useTranslation(["settings", "common"]);
  const titleId = useId();
  const [query, setQuery] = useState("");
  // « Espaces choisis » picked with nothing ticked yet, or after the last tick went: the access
  // still stands as `own`, the list stays open. A subject with no reach of its own is never there.
  const [picked, setPicked] = useState(modes?.value === "chosen");
  const mode = modes && (modes.value === "own" && (picked || !modes.own) ? "chosen" : modes.value);
  const listed = !mode || mode === "chosen" || (mode === "all" && !!modes?.rowsUnderAll);
  const needle = listed ? query.trim().toLocaleLowerCase() : "";
  // The owner row stays whatever the mode or the query: the subject always reaches it.
  const shown = rows.filter(
    (row) =>
      row.owner ||
      (listed && (!needle || spaceLabel(row.space, t).toLocaleLowerCase().includes(needle))),
  );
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
        {title && (
          <h3 id={titleId} className="text-sm font-medium">
            {title}
          </h3>
        )}
        <div className="flex flex-col gap-3">
          {modes && mode && (
            <ModeChoice
              modes={modes}
              mode={mode}
              disabled={disabled}
              labelledBy={title ? titleId : undefined}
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
  disabled,
  labelledBy,
  testId,
  onPick,
}: {
  modes: ReachModes;
  mode: ReachMode;
  disabled: boolean;
  labelledBy?: string;
  testId: string;
  onPick: (mode: ReachMode) => void;
}) {
  const { t } = useTranslation("settings");
  const idPrefix = useId();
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
    { mode: "chosen", label: t("reach.mode.chosen"), off: allLocked && value === "all" },
  ];
  const locked = disabled || !modes.onChange;
  return (
    <RadioGroup
      aria-labelledby={labelledBy}
      aria-label={labelledBy ? undefined : t("reach.team.title")}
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
              <span className="text-sm font-medium">{option.label}</span>
              {option.help && <span className="text-muted-foreground text-xs">{option.help}</span>}
            </label>
          </div>
        );
      })}
    </RadioGroup>
  );
}
