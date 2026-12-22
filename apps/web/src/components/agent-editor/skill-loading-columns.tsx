// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { formatCompactTokens } from "@appstrate/ui/context-window";
import { OptionSelect } from "@/components/app-ui/option-select";
import type { SkillWeight } from "../../hooks/use-packages";
import type { DataColumn } from "../data-table";
import { CellEmpty, CellText } from "../table-cells";
import type { ResourceEntry } from "./types";

const AT_START = "at_start";
const ON_DEMAND = "on_demand";

const WEIGHT_SKELETON = <Skeleton className="h-4 w-11" />;

/** The columns of the skills table alone: when a run loads each skill, and what that costs. */
export function useSkillLoadingColumns({
  weightOf,
  onChange,
}: {
  weightOf: (id: string) => SkillWeight;
  onChange: (next: ResourceEntry) => void;
}): DataColumn<ResourceEntry>[] {
  const { t, i18n } = useTranslation("agents");
  return [
    {
      id: "loading",
      header: t("editor.skillLoading"),
      width: 142,
      control: true,
      placeholder: <Skeleton className="h-8 w-full" />,
      cell: (entry) => (
        <OptionSelect
          value={entry.on_demand ? ON_DEMAND : AT_START}
          onValueChange={(choice) =>
            onChange({ ...entry, on_demand: choice === ON_DEMAND || undefined })
          }
          options={[
            { value: AT_START, label: t("editor.skillAtStart") },
            { value: ON_DEMAND, label: t("editor.skillOnDemand") },
          ]}
          className="h-8 px-2 text-xs"
          aria-label={t("editor.skillLoadingOf", { name: entry.id })}
        />
      ),
    },
    {
      id: "weight",
      header: t("editor.skillWeight"),
      width: 84,
      align: "end",
      placeholder: WEIGHT_SKELETON,
      cell: (entry) => {
        const weight = weightOf(entry.id);
        if (weight === "loading") return WEIGHT_SKELETON;
        if (weight === "unknown") return <CellEmpty />;
        return (
          <CellText className="tabular-nums">
            {`~${formatCompactTokens(weight, i18n.language)}`}
          </CellText>
        );
      },
    },
  ];
}
