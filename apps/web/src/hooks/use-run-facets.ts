// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { FilterSpec } from "../components/list-toolbar";
import type { ListState } from "../lib/list-params";
import { RUN_PERIODS, type RunPeriod } from "../lib/run-period";
import { usePermissions } from "./use-permissions";

const SCOPES = ["me"] as const;
const READ_STATES = ["unread"] as const;
/** Literal keys: the locale scan finds a key only where it is written whole. */
const PERIOD_LABELS: Record<RunPeriod, string> = {
  "24h": "runs.period.24h",
  "7d": "runs.period.7d",
  "30d": "runs.period.30d",
};

/**
 * A run list's filters after status, in order. « Mes runs » only where the reader sees others'
 * runs: in the working space, or in one of the `spaces` a list spans.
 */
export function useRunFacets(
  list: Pick<ListState, "values" | "setValues">,
  spaces: readonly { permissions: readonly string[] }[] | null,
) {
  const { t } = useTranslation("agents");
  const { can } = usePermissions();
  const canSeeEveryRun = spaces
    ? spaces.some((space) => space.permissions.includes("runs:read-all"))
    : can("runs:read-all");
  const scopes = list.values("user", SCOPES);
  const period: RunPeriod | undefined = list.values("period", RUN_PERIODS)[0];
  const readStates = list.values("read", READ_STATES);

  const filters: FilterSpec[] = [
    {
      id: "period",
      label: t("runs.filterPeriod"),
      single: true,
      values: period ? [period] : [],
      options: RUN_PERIODS.map((value) => ({ value, label: t(PERIOD_LABELS[value]) })),
      onChange: list.setValues("period"),
    },
    ...(canSeeEveryRun
      ? [
          {
            id: "user",
            label: t("runs.filterScope"),
            values: scopes,
            options: [{ value: "me", label: t("runs.filterMine") }],
            onChange: list.setValues("user"),
          },
        ]
      : []),
    {
      id: "read",
      label: t("runs.filterRead"),
      values: readStates,
      options: [{ value: "unread", label: t("runs.filterUnread") }],
      onChange: list.setValues("read"),
    },
  ];

  return {
    user: canSeeEveryRun && scopes.includes("me") ? ("me" as const) : undefined,
    period,
    unread: readStates.includes("unread") || undefined,
    filters,
  };
}
