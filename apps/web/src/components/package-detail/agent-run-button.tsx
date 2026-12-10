// SPDX-License-Identifier: Apache-2.0

import type { ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { RunAgentButton } from "../run-agent-button";
import { usePackageDetail } from "../../hooks/use-packages";
import { useAgentRunBlocker } from "../../hooks/use-agent-readiness";
import { blockingIntegrationIds, useAgentConnectionReadiness } from "../../hooks/use-integrations";
import { useOverviewMode } from "../../hooks/use-overview-mode";
import { readinessRefusal } from "../../lib/run-launch";

/** The launch control of the agent page: header and empty runs list render this one. */
export function AgentRunButton({
  packageId,
  versionLabel,
  unsavedReason,
  picker = false,
  ...look
}: {
  packageId: string;
  versionLabel: string | undefined;
  /** Set while the page holds unsaved definition edits a run would not carry. */
  unsavedReason?: string;
  /** Beside the page's space picker (the header's button; the empty runs list has none). */
  picker?: boolean;
} & Pick<ComponentProps<typeof RunAgentButton>, "variant" | "size" | "className">) {
  const { t } = useTranslation("agents");
  const { data: detail } = usePackageDetail("agent", packageId);
  // In « Tous les espaces » the run is judged in the space the reader picks: the detail's own
  // space is hidden, so only what holds in every space blocks, and the launch answers the rest.
  const { on: spanning } = useOverviewMode();
  const blocker = useAgentRunBlocker(packageId, detail, { spanning });
  // The same server resolver as the launch's 409, in the space the page reads, for the version
  // the button launches. Each integration says whether it blocks the run, so a switched-off agent
  // is not read as a connection gap.
  const { data: connections } = useAgentConnectionReadiness(
    spanning ? undefined : packageId,
    versionLabel,
  );
  const connectionGap = connections ? blockingIntegrationIds(connections).length > 0 : false;

  if (!detail) return null;

  return (
    <RunAgentButton
      packageId={packageId}
      detail={detail}
      spaceIds={detail.space_ids}
      picker={picker}
      version={versionLabel}
      disabled={blocker !== null || !!unsavedReason}
      disabledTitle={blocker ? t(blocker) : unsavedReason}
      // A connection gap warns, it does not block: the launch answers it (409 modal).
      connectionWarning={blocker === null && connectionGap}
      // …and its items are the question the click asks before posting.
      knownRefusal={blocker === null ? readinessRefusal(connections, versionLabel) : null}
      showLabel
      {...look}
    />
  );
}
