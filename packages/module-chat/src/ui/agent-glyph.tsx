// SPDX-License-Identifier: Apache-2.0

/**
 * An agent's glyph beside its name: the identity tile it carries in the `/chat/commands` data (the
 * same one the rest of the app draws), the plain bot icon when the data has no such agent yet
 * (deleted agent, data not loaded). The `/` menu, the composer chip, the sent chip and a run's
 * header (in the line's glyph stack) share it.
 */

import { AgentIcon } from "@appstrate/ui/transcript/agent-icon";
import { useKnownAgent, type AgentRef } from "./use-chat-commands.ts";

/** The glyph of an agent the commands query knows. */
export function KnownAgentGlyph({
  agentRef,
  label,
  className,
}: {
  agentRef: AgentRef;
  label: string;
  className?: string;
}) {
  return <AgentIcon agent={useKnownAgent(agentRef)} label={label} className={className} />;
}
