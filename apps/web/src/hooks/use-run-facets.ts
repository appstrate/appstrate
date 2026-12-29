// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { FilterSpec } from "../components/list-toolbar";
import type { ListState } from "../lib/list-params";
import { RUN_PERIODS, type RunPeriod } from "../lib/run-period";
import { useAssistantAccess } from "./use-assistant";
import { usePermissions } from "./use-permissions";

const SCOPES = ["me", "all"] as const;
const READ_STATES = ["unread"] as const;
const MESSAGES = ["shown"] as const;
const TO_DO = ["answer"] as const;
/** Literal keys: the locale scan finds a key only where it is written whole. */
const PERIOD_LABELS: Record<RunPeriod, string> = {
  "24h": "runs.period.24h",
  "7d": "runs.period.7d",
  "30d": "runs.period.30d",
};

/**
 * A run list's filters after status, in order. « Mes runs » only where the reader sees others'
 * runs: in the working space, or in one of the `spaces` a list spans. With `ownFirst`, the list is
 * the reader's own until such a reader picks « Tous ». The messages of the chat only where
 * `withMessages`, and for who has an assistant: no one reads another's.
 */
export function useRunFacets(
  list: Pick<ListState, "values" | "setValues">,
  spaces: readonly { permissions: readonly string[] }[] | null,
  { withMessages, ownFirst = false }: { withMessages: boolean; ownFirst?: boolean },
) {
  const { t } = useTranslation("agents");
  const { can } = usePermissions();
  const canSeeEveryRun = spaces
    ? spaces.some((space) => space.permissions.includes("runs:read-all"))
    : can("runs:read-all");
  const scope = (canSeeEveryRun && list.values("user", SCOPES)[0]) || (ownFirst ? "me" : "all");
  const setScope = list.setValues("user");
  const mine = { value: "me", label: t("runs.filterMine") };
  const scopeFilter: FilterSpec = {
    id: "user",
    label: t("runs.filterScope"),
    ...(ownFirst
      ? {
          single: true,
          values: [scope],
          defaultValue: "me",
          everything: "all",
          options: [mine, { value: "all", label: t("runs.filterEveryone") }],
          onChange: (next) => setScope(next.filter((value) => value !== "me")),
        }
      : { values: scope === "me" ? ["me"] : [], options: [mine], onChange: setScope }),
  };
  const period: RunPeriod | undefined = list.values("period", RUN_PERIODS)[0];
  const offersMessages = useAssistantAccess() === "granted" && withMessages;
  const messages = list.values("messages", MESSAGES);
  const readStates = list.values("read", READ_STATES);
  const toDo = list.values("todo", TO_DO);

  const filters: FilterSpec[] = [
    {
      id: "todo",
      label: t("runs.filterToDo"),
      values: toDo,
      options: [{ value: "answer", label: t("runs.filterAwaitingAnswer") }],
      onChange: list.setValues("todo"),
    },
    {
      id: "period",
      label: t("runs.filterPeriod"),
      single: true,
      values: period ? [period] : [],
      options: RUN_PERIODS.map((value) => ({ value, label: t(PERIOD_LABELS[value]) })),
      onChange: list.setValues("period"),
    },
    ...(canSeeEveryRun ? [scopeFilter] : []),
    {
      id: "read",
      label: t("runs.filterRead"),
      values: readStates,
      options: [{ value: "unread", label: t("runs.filterUnread") }],
      onChange: list.setValues("read"),
    },
    ...(offersMessages
      ? [
          {
            id: "messages",
            label: t("runs.filterMessages"),
            values: messages,
            options: [{ value: "shown", label: t("runs.filterMessagesShown") }],
            onChange: list.setValues("messages"),
          },
        ]
      : []),
  ];

  return {
    user: scope === "me" ? scope : undefined,
    period,
    unread: readStates.includes("unread") || undefined,
    awaitingAnswer: toDo.includes("answer") || undefined,
    messages: (offersMessages && messages.includes("shown")) || undefined,
    filters,
  };
}
