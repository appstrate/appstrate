// SPDX-License-Identifier: Apache-2.0

import { BotIcon } from "lucide-react";
import { cn } from "../cn.ts";
import { IdentityTile } from "../components/identity-tile.tsx";

/** What an agent's tile reads of it. */
export interface AgentAppearance {
  packageId: string;
  icon?: string | null;
  color?: string | null;
}

/** An agent's identity tile beside its name; the plain bot icon for one that is not known. */
export function AgentIcon({
  agent,
  label,
  className,
}: {
  agent: AgentAppearance | undefined;
  label: string;
  className?: string;
}) {
  if (!agent) return <BotIcon className={cn("size-4 shrink-0", className)} aria-hidden="true" />;
  return (
    <IdentityTile
      icon={agent.icon}
      color={agent.color}
      seed={agent.packageId}
      label={label}
      fallbackIcon="lucide:bot"
      className={cn("size-4 shrink-0 rounded-sm", className)}
    />
  );
}
