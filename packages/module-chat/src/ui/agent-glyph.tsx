// SPDX-License-Identifier: Apache-2.0

import { AgentIcon } from "@appstrate/ui/transcript/agent-icon";
import { useKnownAgent } from "./use-chat-commands.ts";

/** The tile of an agent a call of the reply acted on; the plain bot icon for one the commands data lacks. */
export function KnownAgentGlyph({
  packageId,
  label,
  className,
}: {
  packageId: string;
  label: string;
  className?: string;
}) {
  return <AgentIcon agent={useKnownAgent({ packageId })} label={label} className={className} />;
}
