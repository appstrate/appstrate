// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { FilterSpec } from "../components/list-toolbar";
import type { ListState } from "../lib/list-params";

const MODES = ["task", "conversation"] as const;
const EVERY = "all";

/**
 * The mode dimension of a run list: the messages of conversations held with runs, or the other
 * runs. « Tout » is the dimension left empty: neither the address nor the request carries it.
 */
export function useRunModeFilter(list: Pick<ListState, "values" | "setValues">) {
  const { t } = useTranslation("agents");
  const [picked] = list.values("mode", MODES);
  const write = list.setValues("mode");
  const filter: FilterSpec = {
    id: "mode",
    label: t("runs.filterMode"),
    single: true,
    values: picked ? [picked] : [],
    everything: EVERY,
    options: [
      { value: EVERY, label: t("runs.modeAll") },
      { value: "task", label: t("runs.modeTask") },
      { value: "conversation", label: t("runs.modeConversation") },
    ],
    onChange: ([next]) => write(next === undefined || next === EVERY ? [] : [next]),
  };
  return { inConversation: picked && picked === "conversation", filter };
}
