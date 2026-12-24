// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { FilterSpec } from "../components/list-toolbar";
import type { ListState } from "../lib/list-params";

const MODES = ["all", "task", "conversation"] as const;

/** The runs of conversations, or the others. « Tout », the default, leaves the address empty. */
export function useRunModeFilter(list: Pick<ListState, "values" | "setValues">) {
  const { t } = useTranslation("agents");
  const picked = list.values("mode", MODES)[0] ?? "all";
  const write = list.setValues("mode");
  const filter: FilterSpec = {
    id: "mode",
    label: t("runs.filterMode"),
    single: true,
    values: [picked],
    defaultValues: ["all"],
    everything: "all",
    options: [
      { value: "all", label: t("runs.modeAll") },
      { value: "task", label: t("runs.modeTask") },
      { value: "conversation", label: t("runs.modeConversation") },
    ],
    onChange: (next) => write(next.filter((value) => value !== "all")),
  };
  return { inConversation: picked === "all" ? undefined : picked === "conversation", filter };
}
