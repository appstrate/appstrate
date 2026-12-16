// SPDX-License-Identifier: Apache-2.0

import { useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import type { FilterSpec } from "../components/list-toolbar";
import type { ListState } from "../lib/list-params";
import { agentFilterOptions, readAgentParam } from "../lib/agent-filter";
import { useAgents } from "./use-packages";

/**
 * The « Agent » dimension of a page list whose endpoint takes one `packageId` (runs, files): one
 * agent at most, read from the page's `?agent=`. `filter` is null when there is nothing to pick
 * (no agent is readable and none is chosen).
 */
export function useAgentFilter(list: Pick<ListState, "setValues">, spanning: boolean) {
  const { t } = useTranslation("common");
  const [params] = useSearchParams();
  const agent = readAgentParam(params.get("agent"));
  const { data: agents } = useAgents({ spanning });
  const options = agentFilterOptions(agents ?? [], agent);

  const filter: FilterSpec | null =
    options.length > 0
      ? {
          id: "agent",
          label: t("toolbar.filterAgent"),
          single: true,
          values: agent ? [agent] : [],
          options,
          onChange: list.setValues("agent"),
        }
      : null;
  return { agent, filter };
}
