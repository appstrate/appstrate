// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { Fact } from "@appstrate/ui/components/fact-grid";
import type { EnrichedRun, RelatedRun } from "@appstrate/shared-types";
import { useRunAgentName } from "../../hooks/use-run-agent-name";
import { useRunOfOrg } from "../../hooks/use-run-of-org";
import { useRunPageHref } from "../../hooks/use-run-page-href";
import { isQueryInFlight } from "../../lib/query-state";
import { runReference } from "../../lib/run-title";
import { SkeletonLine } from "../skeleton-line";

/**
 * « Run parent »: the run that launched this one, linked when its page opens for the reader, no fact
 * otherwise. Its tree gives a sub-run's (`parent`); the row of a run launched by calling the MCP
 * server names it, unless it is in another space: the organization's route does.
 */
export function RunParentFact({
  run,
  parent,
}: {
  run: EnrichedRun;
  parent: RelatedRun | undefined;
}) {
  const { t } = useTranslation("agents");
  const known = parent ?? run.origin_run;
  const query = useRunOfOrg(known || run.root_run_id ? null : run.origin_run_id, run.spaceId);
  const found = known ?? query.data;
  if (found) return <ParentFact parent={found} spaceId={run.spaceId} />;
  if (!isQueryInFlight(query)) return null;
  return (
    <Fact label={t("run.triggerType.parent")}>
      <SkeletonLine className="w-24" />
    </Fact>
  );
}

function ParentFact({ parent, spaceId }: { parent: RelatedRun; spaceId: string }) {
  const { t } = useTranslation("agents");
  const href = useRunPageHref(parent);
  const agentName = useRunAgentName({ spanning: parent.spaceId !== spaceId });
  if (!href) return null;
  return (
    <Fact label={t("run.triggerType.parent")}>
      <Link
        className="text-primary hover:underline"
        to={href}
        // Its number, for the page to show before it loads.
        state={{ runNumber: parent.runNumber }}
      >
        {runReference(agentName(parent), parent)}
      </Link>
    </Fact>
  );
}
