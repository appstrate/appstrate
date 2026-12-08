// SPDX-License-Identifier: Apache-2.0

/**
 * The one editor of « where does this reach »: the personal-spaces axis (for a subject that has
 * one), one checkbox, the team-spaces axis as « every team space » or « only the chosen ones », and the chosen
 * list. The subject's owner space, when it has one, is a row of its section, first. A package's
 * audience, an OAuth client's access and a connection's sharing each hand it their own data,
 * permissions and sentences; it reports and owns no state of theirs.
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

/** One space of a list. */
interface ReachRow {
  space: TeamSpace;
  checked: boolean;
  /** This row alone cannot be changed (a space the reader may not act in). */
  disabled?: boolean;
  /** The subject's owner space: « Espace propriétaire » under the name, and kept by the search. */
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

interface ReachTeam {
  title?: string;
  all: boolean;
  /** Absent for a reader who may not change the axis: it then only shows where it stands. */
  onAllChange?: (all: boolean) => void;
  /** What « every team space » means for this subject, one sentence. */
  allHelp: string;
  rows: readonly ReachRow[];
  /** The rows stay under « every team space »: each then switches its space on or off. */
  rowsUnderAll?: boolean;
  onToggle: (spaceId: string, checked: boolean) => void;
  /** The spaces are still being read: the list is a skeleton, never an empty text. */
  loading?: boolean;
  disabled?: boolean;
  /** Under the axis (a warning). */
  note?: ReactNode;
  /**
   * Prefixes the rows' test ids (`<testId>-<spaceId>`), the axis' (`<testId>-all`, `-chosen`), the
   * search field's (`-search`) and the empty sentence's (`-empty`).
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
  const { t } = useTranslation("settings");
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
          <ul aria-label={t("reach.owner")} className="rounded-lg border">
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
  all,
  onAllChange,
  allHelp,
  rows,
  rowsUnderAll = false,
  onToggle,
  loading = false,
  disabled = false,
  note,
  testId,
}: ReachTeam) {
  const { t } = useTranslation(["settings", "common"]);
  const idPrefix = useId();
  const titleId = useId();
  const [query, setQuery] = useState("");
  const needle = query.trim().toLocaleLowerCase();
  // The owner row stays whatever the query: the subject always reaches it.
  const shown = needle
    ? rows.filter(
        (row) => row.owner || spaceLabel(row.space, t).toLocaleLowerCase().includes(needle),
      )
    : rows;
  const empty = needle ? shown.every((row) => row.owner) : shown.length === 0;
  // The axis shows where it stands even for a reader who cannot move it, but not an empty choice.
  const axisShown = !!onAllChange || all;
  const axisLocked = disabled || !onAllChange;

  return (
    <>
      <section className="flex flex-col gap-2">
        {title && (
          <h3 id={titleId} className="text-sm font-medium">
            {title}
          </h3>
        )}
        <div className="flex flex-col gap-3">
          {axisShown && (
            <RadioGroup
              aria-labelledby={title ? titleId : undefined}
              aria-label={title ? undefined : t("reach.team.title")}
              className="flex flex-col gap-2"
              value={all ? "all" : "chosen"}
              onValueChange={(next) => onAllChange?.(next === "all")}
              disabled={axisLocked}
              data-testid={`${testId}-axis`}
            >
              {(["all", "chosen"] as const).map((axis) => (
                <div key={axis} className="flex items-start gap-2">
                  <RadioGroupItem
                    id={`${idPrefix}-${axis}`}
                    value={axis}
                    className="mt-0.5"
                    data-testid={`${testId}-${axis}`}
                  />
                  <label
                    htmlFor={`${idPrefix}-${axis}`}
                    className={cn("grid gap-1 leading-none", !axisLocked && "cursor-pointer")}
                  >
                    <span className="text-sm font-medium">
                      {axis === "all" ? t("reach.team.all") : t("reach.team.chosen")}
                    </span>
                    {axis === "all" && (
                      <span className="text-muted-foreground text-xs">{allHelp}</span>
                    )}
                  </label>
                </div>
              ))}
            </RadioGroup>
          )}
          {(!all || rowsUnderAll) && (
            <div className="flex flex-col gap-2">
              {rows.length >= SEARCH_FROM && (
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
                  {shown.length > 0 && (
                    <ul
                      aria-label={t("reach.team.chosen")}
                      className="divide-border max-h-[min(15rem,30svh)] divide-y overflow-y-auto rounded-lg border"
                    >
                      {shown.map((row) => (
                        <ReachRowItem
                          key={row.space.id}
                          row={row}
                          testId={`${testId}-${row.space.id}`}
                          disabled={disabled}
                          onToggle={(checked) => onToggle(row.space.id, checked)}
                        />
                      ))}
                    </ul>
                  )}
                  {empty && (
                    <p className="text-muted-foreground text-sm" data-testid={`${testId}-empty`}>
                      {needle ? t("toolbar.noResults", { ns: "common" }) : t("reach.team.none")}
                    </p>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </section>
      {note}
    </>
  );
}
