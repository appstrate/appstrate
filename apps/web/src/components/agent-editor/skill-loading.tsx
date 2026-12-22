// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { TableCell, TableHead } from "@appstrate/ui/components/table";
import { formatCompactTokens } from "@appstrate/ui/context-window";
import { OptionSelect } from "@/components/app-ui/option-select";
import type { SkillWeight } from "../../hooks/use-packages";
import type { ResourceEntry } from "./types";

const AT_START = "at_start";
const ON_DEMAND = "on_demand";

/** The columns of the skills table alone: when a run loads each skill, and what that costs. */
export function SkillLoadingHeads() {
  const { t } = useTranslation("agents");
  return (
    <>
      <TableHead className="w-40">{t("editor.skillLoading")}</TableHead>
      <TableHead className="w-24">{t("editor.skillWeight")}</TableHead>
    </>
  );
}

export function SkillLoadingCells({
  entry,
  weight,
  onChange,
}: {
  entry: ResourceEntry;
  weight: SkillWeight;
  onChange: (next: ResourceEntry) => void;
}) {
  const { t, i18n } = useTranslation("agents");
  return (
    <>
      <TableCell>
        <OptionSelect
          value={entry.on_demand ? ON_DEMAND : AT_START}
          onValueChange={(choice) =>
            onChange({ ...entry, on_demand: choice === ON_DEMAND || undefined })
          }
          options={[
            { value: AT_START, label: t("editor.skillAtStart") },
            { value: ON_DEMAND, label: t("editor.skillOnDemand") },
          ]}
          className="h-8 w-[130px] text-xs"
          aria-label={t("editor.skillLoadingOf", { name: entry.id })}
        />
      </TableCell>
      <TableCell className="text-muted-foreground text-sm whitespace-nowrap tabular-nums">
        {weight === "loading" ? (
          <Skeleton className="h-5 w-12" />
        ) : weight === "unknown" ? (
          "—"
        ) : (
          `~${formatCompactTokens(weight, i18n.language)}`
        )}
      </TableCell>
    </>
  );
}

/** What the skills loaded at start take together; nothing when there is none. */
export function SkillsAtStartTotal({
  entries,
  weightOf,
}: {
  entries: readonly ResourceEntry[];
  weightOf: (id: string) => SkillWeight;
}) {
  const { t, i18n } = useTranslation("agents");
  const weights = entries.filter((entry) => !entry.on_demand).map((entry) => weightOf(entry.id));
  if (weights.length === 0) return null;
  if (weights.includes("loading")) return <Skeleton className="h-4 w-40" />;
  const known = weights.filter((weight) => typeof weight === "number");
  const tokens = formatCompactTokens(
    known.reduce((sum, weight) => sum + weight, 0),
    i18n.language,
  );
  const unknown = weights.length - known.length;
  return (
    <span className="text-muted-foreground text-xs">
      {known.length === 0
        ? t("editor.skillsAtStartUnknown")
        : unknown === 0
          ? t("editor.skillsAtStart", { tokens })
          : t("editor.skillsAtStartPartial", { tokens, count: unknown })}
    </span>
  );
}
