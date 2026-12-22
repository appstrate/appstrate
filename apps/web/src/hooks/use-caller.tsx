// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Globe, MessageSquare } from "lucide-react";
import { PackageIcon } from "../components/package-icon";
import { CALLER_LABELS } from "../lib/integration-calls";
import type { IntegrationCall } from "./use-integration-usage";
import { useAgentIdentities } from "./use-run-agent-identity";
import { useSpansSpaces } from "./use-spans-spaces";

/** What is recorded of a caller: one call's, or that of the calls counted together (no person). */
type RecordedCaller = Pick<IntegrationCall, "origin" | "agent_package_id" | "agent_name"> &
  Partial<Pick<IntegrationCall, "actor_name">>;

export interface Caller {
  name: string;
  /** 16 px and decorative: the name is always written next to it. */
  icon: ReactNode;
}

/**
 * Who made recorded calls, as every surface names and draws them: the agent, else the kind of
 * caller and the person behind it. `count` words that kind for one call or for several.
 */
export function useCaller(): (caller: RecordedCaller, count?: number) => Caller {
  const { t } = useTranslation("settings");
  const identities = useAgentIdentities(useSpansSpaces());

  return ({ origin, agent_package_id, agent_name, actor_name }, count = 1) => {
    const agentId = origin === "agent" ? agent_package_id : null;
    const kind = t(CALLER_LABELS[origin], { count });
    // « Agent supprimé · Marie » would name the agent.
    const person = origin === "deleted_agent" ? null : actor_name;
    const name = agent_name ?? agentId ?? (person ? `${kind} · ${person}` : kind);

    if (origin === "chat" || origin === "api") {
      const Glyph = origin === "chat" ? MessageSquare : Globe;
      return {
        name,
        icon: <Glyph className="text-muted-foreground size-4 shrink-0" aria-hidden />,
      };
    }
    const identity = agentId ? identities.get(agentId) : undefined;
    return {
      name,
      icon: (
        <PackageIcon
          type="agent"
          id={agentId ?? origin}
          name={name}
          icon={identity?.icon}
          // A colour is drawn from an agent's id: without one, none is made up.
          color={agentId ? identity?.color : "neutral"}
          size="xs"
          className={origin === "deleted_agent" ? "opacity-50" : undefined}
        />
      ),
    };
  };
}
