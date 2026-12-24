// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { FilterSpec } from "../components/list-toolbar";
import type { ListState } from "../lib/list-params";
import type { CardItem } from "../lib/package-card-item";
import { INTERACTION_SIDES, ofInteraction } from "../lib/package-collection";

/** The list parameter the choice lives in. */
export const INTERACTION_PARAM = "interaction";

const EVERY = "all";

/**
 * The Conversation dimension of an agents list, for a list that knows each agent's mark. « Tous » is
 * the dimension left empty: the address then carries nothing.
 */
export function useAgentInteractionFilter(list: Pick<ListState, "values" | "setValues">) {
  const { t } = useTranslation("agents");
  const [picked] = list.values(INTERACTION_PARAM, INTERACTION_SIDES);
  const write = list.setValues(INTERACTION_PARAM);
  const filter: FilterSpec = {
    id: INTERACTION_PARAM,
    label: t("list.filter.interaction"),
    single: true,
    values: picked ? [picked] : [],
    everything: EVERY,
    options: [
      { value: EVERY, label: t("list.filter.interactionAll") },
      { value: "conversation", label: t("list.badgeConversation") },
      { value: "other", label: t("list.filter.interactionOther") },
    ],
    onChange: ([next]) => write(next === undefined || next === EVERY ? [] : [next]),
  };
  return { filter, narrow: (items: CardItem[]) => (picked ? ofInteraction(items, picked) : items) };
}
