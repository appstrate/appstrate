// SPDX-License-Identifier: Apache-2.0

import { AgentIcon } from "@appstrate/ui/transcript/agent-icon";
import { useAgentIdentities } from "../../hooks/use-run-agent-identity";

/** The tile of agent `packageId`, whichever space it is in; the plain icon for one the reader has none of. */
export function KnownAgentIcon({
  packageId,
  label,
  className,
}: {
  packageId: string;
  label: string;
  className?: string;
}) {
  const identity = useAgentIdentities(true).get(packageId);
  return (
    <AgentIcon agent={identity && { packageId, ...identity }} label={label} className={className} />
  );
}
