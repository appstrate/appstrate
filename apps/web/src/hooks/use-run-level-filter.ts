// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { FilterSpec } from "../components/list-toolbar";
import type { ListState } from "../lib/list-params";

const LEVELS = ["root", "all"] as const;

/** `root`: the runs no other run launched, their sub-runs unfolding under them. `all`: every run, flat. */
export type RunLevel = (typeof LEVELS)[number];

/**
 * The level dimension of a run list, on the screen's own default: always one of the two, and only
 * the other one is written to the list's state.
 */
export function useRunLevelFilter(
  list: Pick<ListState, "values" | "setValues">,
  defaultLevel: RunLevel,
) {
  const { t } = useTranslation("agents");
  const level = list.values("level", LEVELS)[0] ?? defaultLevel;
  const write = list.setValues("level");
  const setLevel = (next: string = defaultLevel) => write(next === defaultLevel ? [] : [next]);
  const filter: FilterSpec = {
    id: "level",
    label: t("runs.filterLevel"),
    single: true,
    values: [level],
    defaultValues: [defaultLevel],
    everything: "all",
    options: [
      { value: "root", label: t("runs.levelRoot") },
      { value: "all", label: t("runs.levelAll") },
    ],
    onChange: ([next]) => setLevel(next),
  };
  return { level, showEveryLevel: () => setLevel("all"), filter };
}
