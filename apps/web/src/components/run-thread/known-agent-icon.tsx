// SPDX-License-Identifier: Apache-2.0

import { AgentIcon } from "@appstrate/ui/transcript/agent-icon";
import { useAgentIdentities } from "../../hooks/use-run-agent-identity";

/** The tile of agent `packageId`, whichever space it is in; the plain icon without one, or for one the reader lacks. */
export function KnownAgentIcon({
  packageId,
  label,
  className,
}: {
  packageId: string | null | undefined;
  label: string;
  className?: string;
}) {
  const identity = useAgentIdentities(true, !!packageId).get(packageId ?? "");
  return (
    <AgentIcon
      agent={packageId && identity ? { packageId, ...identity } : undefined}
      label={label}
      className={className}
    />
  );
}
