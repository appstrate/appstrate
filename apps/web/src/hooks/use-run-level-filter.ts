// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { FilterSpec } from "../components/list-toolbar";
import type { ListState } from "../lib/list-params";

const LEVELS = ["root", "all"] as const;

/**
 * The level dimension of a run list. `root`: the runs no other run launched, unfolding their
 * sub-runs; `all`: every run, flat. The list's state holds it only off the screen's default.
 */
export function useRunLevelFilter(
  list: Pick<ListState, "values" | "setValues">,
  defaultLevel: (typeof LEVELS)[number],
) {
  const { t } = useTranslation("agents");
  const picked = list.values("level", LEVELS)[0] ?? defaultLevel;
  const write = list.setValues("level");
  const setLevel = (next: string = defaultLevel) => write(next === defaultLevel ? [] : [next]);
  const filter: FilterSpec = {
    id: "level",
    label: t("runs.filterLevel"),
    single: true,
    values: [picked],
    defaultValues: [defaultLevel],
    everything: "all",
    options: [
      { value: "root", label: t("runs.levelRoot") },
      { value: "all", label: t("runs.levelAll") },
    ],
    onChange: ([next]) => setLevel(next),
  };
  return {
    level: picked === "root" ? picked : undefined,
    showEveryLevel: () => setLevel("all"),
    filter,
  };
}
