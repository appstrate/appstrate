// SPDX-License-Identifier: Apache-2.0

/**
 * The one editor of « where does this reach »: the personal-spaces axis (for a subject that has
 * one), the team-spaces axis as « every team space » or « only the chosen ones », and the chosen
 * list. A package's audience, an OAuth client's access and a connection's sharing each hand it
 * their own data, permissions and sentences; it reports and owns no state of theirs.
 */

import { useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@appstrate/ui/cn";
import { Input } from "@appstrate/ui/components/input";
import { Label } from "@appstrate/ui/components/label";
import { RadioGroup, RadioGroupItem } from "@appstrate/ui/components/radio-group";
import { toggleVariants } from "@appstrate/ui/components/toggle";
import { CheckboxField } from "./app-ui/checkbox-field";
import { ConfirmModal } from "./confirm-modal";
import { TextSkeleton } from "./loading-skeletons";
import { SpaceName } from "./space-name";
import { spaceLabel } from "../lib/space-label";
import { isListedSpace, type TeamSpace } from "../lib/team-space";

/** One team space of the chosen list. */
export interface ReachRow {
  space: TeamSpace;
  checked: boolean;
  /** This row alone cannot be changed (a space the reader may not act in). */
  disabled?: boolean;
  /** Follows the name (« Ici »). */
  marker?: ReactNode;
  /** A line under the name. */
  description?: ReactNode;
  /** A control at the end of the row. */
  action?: ReactNode;
}

export interface ReachPersonal<V extends string = string> {
  title: string;
  choices: readonly { value: V; label: string }[];
  value: V;
  onChange: (value: V) => void;
  /** The sentence about the chosen one. */
  help: string;
  disabled?: boolean;
  /** A choice that cannot serve, and why: disabled, with the reason under the group. */
  blocked?: { choice: V; reason: string };
  /** Under the axis (a warning). */
  note?: ReactNode;
  /** Prefixes the choices' test ids (`<testId>-<value>`) and the axis' (`<testId>-axis`). */
  testId: string;
}

export interface ReachTeam {
  title?: string;
  all: boolean;
  /** Absent for a reader who may not change the axis: it then only shows where it stands. */
  onAllChange?: (all: boolean) => void;
  /** What « every team space » means for this subject, one sentence. Also the confirmation's body. */
  allHelp: string;
  /**
   * The axis applies at once, with no Save behind it: opening to every team space is asked first. A
   * subject edited as a draft confirms with its own Save.
   */
  confirmAll?: boolean;
  rows: readonly ReachRow[];
  onToggle: (spaceId: string, checked: boolean) => void;
  /** The spaces are still being read: the list is a skeleton, never an empty text. */
  loading?: boolean;
  disabled?: boolean;
  /** Under the axis (a warning). */
  note?: ReactNode;
  /** Prefixes the rows' test ids (`<testId>-<spaceId>`) and the axis' (`<testId>-all`, `-chosen`). */
  testId: string;
}

/** From this many rows on, a search field filters them. */
const SEARCH_FROM = 8;

export function ReachEditor<V extends string>({
  personal,
  team,
}: {
  personal?: ReachPersonal<V>;
  team: ReachTeam;
}) {
  return (
    <>
      {personal && <PersonalAxis {...personal} />}
      <TeamAxis {...team} />
    </>
  );
}

function PersonalAxis<V extends string>({
  title,
  choices,
  value,
  onChange,
  help,
  disabled,
  blocked,
  note,
  testId,
}: ReachPersonal<V>) {
  const labelId = useId();
  const helpId = useId();
  const reasonId = useId();
  return (
    <>
      <section className="flex flex-col gap-2">
        <h3 id={labelId} className="text-sm font-medium">
          {title}
        </h3>
        <RadioGroup
          aria-labelledby={labelId}
          aria-describedby={blocked ? `${helpId} ${reasonId}` : helpId}
          className={cn(
            "grid grid-cols-1 gap-1",
            choices.length === 3 ? "sm:grid-cols-3" : "sm:grid-cols-2",
          )}
          value={value}
          onValueChange={(next) => onChange(next as V)}
          disabled={disabled}
          data-testid={`${testId}-axis`}
        >
          {choices.map((choice) => {
            const refused = blocked?.choice === choice.value;
            return (
              <Label
                key={choice.value}
                className={refused ? "cursor-not-allowed" : "cursor-pointer"}
              >
                <RadioGroupItem
                  value={choice.value}
                  disabled={refused}
                  aria-describedby={refused ? reasonId : undefined}
                  data-testid={`${testId}-${choice.value}`}
                  className="peer sr-only"
                />
                <span
                  className={cn(
                    toggleVariants({ variant: "outline" }),
                    "peer-focus-visible:ring-ring peer-data-checked:bg-accent peer-data-checked:text-accent-foreground h-auto min-h-10 w-full py-2 text-center peer-focus-visible:ring-2 peer-focus-visible:ring-offset-2 peer-disabled:opacity-50",
                  )}
                >
                  {choice.label}
                </span>
              </Label>
            );
          })}
        </RadioGroup>
        <p id={helpId} className="text-muted-foreground text-xs">
          {help}
        </p>
        {blocked && (
          <p id={reasonId} className="text-muted-foreground text-xs">
            {blocked.reason}
          </p>
        )}
      </section>
      {note}
    </>
  );
}

function TeamAxis({
  title,
  all,
  onAllChange,
  allHelp,
  confirmAll = false,
  rows,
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
  const [confirming, setConfirming] = useState(false);
  const needle = query.trim().toLocaleLowerCase();
  const shown = needle
    ? rows.filter((row) => spaceLabel(row.space, t).toLocaleLowerCase().includes(needle))
    : rows;
  // The axis shows where it stands even for a reader who cannot move it, but not an empty choice.
  const axisShown = !!onAllChange || all;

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
              onValueChange={(next) =>
                next === "all" && confirmAll ? setConfirming(true) : onAllChange?.(next === "all")
              }
              disabled={disabled || !onAllChange}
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
                    className="grid cursor-pointer gap-1 leading-none"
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
          {!all && (
            <div className="flex flex-col gap-2">
              {rows.length >= SEARCH_FROM && (
                <Input
                  type="search"
                  className="h-8"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={t("reach.team.search")}
                  aria-label={t("reach.team.search")}
                />
              )}
              {loading ? (
                <TextSkeleton lines={3} />
              ) : shown.length === 0 ? (
                <p className="text-muted-foreground text-sm">
                  {needle ? t("toolbar.noResults", { ns: "common" }) : t("reach.team.none")}
                </p>
              ) : (
                <ul
                  aria-label={t("reach.team.chosen")}
                  className="divide-border max-h-[min(15rem,30svh)] divide-y overflow-y-auto rounded-lg border"
                >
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
      </section>
      {note}
      {confirmAll && (
        <ConfirmModal
          open={confirming}
          onClose={() => setConfirming(false)}
          variant="default"
          title={t("reach.confirmAll.title")}
          description={allHelp}
          confirmLabel={t("reach.confirmAll.confirm")}
          onConfirm={() => {
            setConfirming(false);
            onAllChange?.(true);
          }}
        />
      )}
    </>
  );
}
