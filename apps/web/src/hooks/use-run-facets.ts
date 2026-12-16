// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { FilterSpec } from "../components/list-toolbar";
import type { ListState } from "../lib/list-params";
import { RUN_PERIODS, type RunPeriod } from "../lib/run-period";

const SCOPES = ["me"] as const;
const READ_STATES = ["unread"] as const;
/** Literal keys: the locale scan finds a key only where it is written whole. */
const PERIOD_LABELS: Record<RunPeriod, string> = {
  "24h": "runs.period.24h",
  "7d": "runs.period.7d",
  "30d": "runs.period.30d",
};

/**
 * The dimensions a list of several runs offers beside status and search (the runs page, an
 * agent's tab), read from and written to the list's own state: « Mes runs » (only where the
 * reader sees others' runs: without `runs:read-all` the list is already theirs), the period (one
 * at most: the endpoint takes one start date), and the unread runs.
 */
export function useRunFacets(
  list: Pick<ListState, "values" | "setValues">,
  { canSeeEveryRun }: { canSeeEveryRun: boolean },
) {
  const { t } = useTranslation("agents");
  const scopes = list.values("user", SCOPES);
  // A hand-written URL may carry two periods: the first one counts, and is the one shown.
  const period: RunPeriod | undefined = list.values("period", RUN_PERIODS)[0];
  const readStates = list.values("read", READ_STATES);

  const scope: FilterSpec | null = canSeeEveryRun
    ? {
        id: "user",
        label: t("runs.filterScope"),
        values: scopes,
        options: [{ value: "me", label: t("runs.filterMine") }],
        onChange: list.setValues("user"),
      }
    : null;
  const periodFilter: FilterSpec = {
    id: "period",
    label: t("runs.filterPeriod"),
    single: true,
    values: period ? [period] : [],
    options: RUN_PERIODS.map((value) => ({ value, label: t(PERIOD_LABELS[value]) })),
    onChange: list.setValues("period"),
  };
  const read: FilterSpec = {
    id: "read",
    label: t("runs.filterRead"),
    values: readStates,
    options: [{ value: "unread", label: t("runs.filterUnread") }],
    onChange: list.setValues("read"),
  };

  return {
    user: canSeeEveryRun && scopes.includes("me") ? ("me" as const) : undefined,
    period,
    unread: readStates.includes("unread") || undefined,
    filters: { scope, period: periodFilter, read },
  };
}
