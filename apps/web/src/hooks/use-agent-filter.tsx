// SPDX-License-Identifier: Apache-2.0

import type { FilterSpec } from "../components/list-toolbar";
import { PackageIcon } from "../components/package-icon";
import type { ListState } from "../lib/list-params";
import { agentChoices, isPackageId } from "../lib/agent-filter";
import { useAgents } from "./use-packages";

/** The agent filter of a list whose endpoint takes one `packageId`; null with nothing to pick. */
export function useAgentFilter(
  list: Pick<ListState, "values" | "setValues">,
  { label, spanning }: { label: string; spanning: boolean },
) {
  const agent = list.values("agent", isPackageId)[0];
  const { data: agents } = useAgents({ spanning });
  const choices = agentChoices(agents ?? [], agent);

  const filter: FilterSpec | null =
    choices.length > 0
      ? {
          id: "agent",
          label,
          single: true,
          values: agent ? [agent] : [],
          options: choices.map((choice) => ({
            value: choice.id,
            label: choice.label,
            icon: (
              <PackageIcon
                type="agent"
                id={choice.id}
                name={choice.label}
                icon={choice.icon}
                color={choice.color}
                size="xs"
              />
            ),
          })),
          onChange: list.setValues("agent"),
        }
      : null;
  return { agent, filter };
}
