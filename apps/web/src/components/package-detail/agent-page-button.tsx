// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { usePackageDetail } from "../../hooks/use-packages";
import { useAgentRunBlocker } from "../../hooks/use-agent-readiness";
import { useAgentConnectionReadiness } from "../../hooks/use-integrations";
import { useSpansSpaces } from "../../hooks/use-spans-spaces";
import { readinessRefusal } from "../../lib/run-launch";
import { RunAgentButton, type AgentButtonLook } from "../run-agent-button";

/**
 * « Lancer » on the agent's page, with what the page knows of what blocks it and what it warns of:
 * header and empty runs list render this one.
 */
export function AgentPageButton({
  packageId,
  ...look
}: { packageId: string } & Omit<AgentButtonLook, "showLabel">) {
  const { t } = useTranslation("agents");
  const { data: detail } = usePackageDetail("agent", packageId);
  // In « Tous les espaces » the run is judged in the space the reader picks: the detail's own
  // space is hidden, so only what holds in every space blocks, and the launch answers the rest.
  const spanning = useSpansSpaces();
  const blocker = useAgentRunBlocker(packageId, detail, { spanning });
  // Same resolver as the launch's 409, for the agent's default version.
  const { data: connections } = useAgentConnectionReadiness(spanning ? undefined : packageId);
  if (!detail) return null;
  return (
    <RunAgentButton
      packageId={packageId}
      detail={detail}
      spaceIds={detail.space_ids}
      displayName={detail.display_name ?? packageId}
      ownerSpaceId={detail.home_space_id}
      disabled={blocker !== null}
      disabledTitle={blocker ? t(blocker) : undefined}
      // A connection gap warns, it does not block: the click opens its 409 modal before posting.
      knownRefusal={blocker === null ? readinessRefusal(connections, undefined) : null}
      showLabel
      {...look}
    />
  );
}
