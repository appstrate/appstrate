// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { CornerLeftUp } from "lucide-react";
import type { EnrichedRun, RelatedRun } from "@appstrate/shared-types";
import { useRunAgentName } from "../../hooks/use-run-agent-name";
import { useRunOfOrg } from "../../hooks/use-run-of-org";
import { useRunPageHref } from "../../hooks/use-run-page-href";
import { isQueryInFlight } from "../../lib/query-state";
import { runReference } from "../../lib/run-title";
import { RunLine } from "../run-line";
import { SkeletonLine } from "../skeleton-line";

/**
 * The run that launched this root by calling the MCP server, linked when its page opens for the
 * reader. The run's row names it, unless it is in another space: the organization's route does.
 */
export function RunOriginLink({ run }: { run: EnrichedRun }) {
  const query = useRunOfOrg(run.origin_run ? null : run.origin_run_id, run.spaceId);
  const parent = run.origin_run ?? query.data;
  if (parent) return <RunParentLink parent={parent} spaceId={run.spaceId} />;
  return isQueryInFlight(query) ? <SkeletonLine className="w-52 max-w-full text-xs" /> : null;
}

/** The way back to the run that launched one of `spaceId`. */
export function RunParentLink({
  parent,
  spaceId,
  className,
}: {
  parent: RelatedRun;
  spaceId: string;
  className?: string;
}) {
  const { t } = useTranslation("agents");
  const href = useRunPageHref(parent);
  const agentName = useRunAgentName({ spanning: parent.spaceId !== spaceId });
  if (!href) return null;
  return (
    <RunLine
      href={href}
      runNumber={parent.runNumber}
      icon={CornerLeftUp}
      label={t("runs.parentRun", { run: runReference(agentName(parent), parent) })}
      className={className}
    />
  );
}
