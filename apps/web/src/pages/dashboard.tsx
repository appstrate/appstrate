// SPDX-License-Identifier: Apache-2.0

import type { AgentListItem, EnrichedRun } from "@appstrate/shared-types";
import { useFirstName } from "../hooks/use-first-name";
import { listedAgents, useAgents } from "../hooks/use-packages";
import { useAllSchedules } from "../hooks/use-schedules";
import { useFirstRunsPage } from "../hooks/use-paginated-runs";
import { usePermissions } from "../hooks/use-permissions";
import { useSpansSpaces } from "../hooks/use-spans-spaces";
import { ErrorState } from "../components/page-states";
import { DashboardBodySkeleton } from "../components/loading-skeletons";
import { useRunAgentName } from "../hooks/use-run-agent-name";
import { DashboardContent, DashboardHeader } from "./dashboard-content";

const RECENT_RUNS = 15;
/** The route's largest page: one exchange in progress may fill the recent runs. */
const RUNS_ORDERING_AGENTS = 100;

/** `agents` by their last run in `runs`, newest first; those with none after, in the order given. */
function byLastRun(
  agents: readonly AgentListItem[],
  runs: readonly Pick<EnrichedRun, "packageId">[],
) {
  const rank = ({ id }: AgentListItem) => {
    const last = runs.findIndex((run) => run.packageId === id);
    return last < 0 ? runs.length : last;
  };
  return [...agents].sort((a, b) => rank(a) - rank(b));
}

/**
 * `/o/:org/s/:space/dashboard`: the working space's dashboard, or in « Tous les espaces » the organization's home, drawn from every
 * space the reader reaches (the org routes of its three lists).
 */
export function DashboardPage() {
  // Every query gates itself on its guard; `DashboardContent` draws a section only when its read is open and non-empty.
  const { ready } = usePermissions();
  const spanning = useSpansSpaces();
  const {
    data: runsData,
    isLoading: runsLoading,
    error: runsError,
  } = useFirstRunsPage({ level: "root", limit: RECENT_RUNS, spanning });
  const running = useFirstRunsPage({
    level: "root",
    status: ["running"],
    limit: 1,
    spanning,
  });
  const { data: agents, isLoading: agentsLoading, error: agentsError } = useAgents({ spanning });
  // The same query as the agents above: no second request.
  const agentName = useRunAgentName({ spanning });
  // Their failure is not the dashboard's, but the body waits so nothing reflows from « none ».
  const { data: schedules, isLoading: schedulesLoading } = useAllSchedules({ spanning });
  const orderingRuns = useFirstRunsPage({
    level: "root",
    fields: ["packageId"],
    limit: RUNS_ORDERING_AGENTS,
    spanning,
  });
  const firstName = useFirstName();

  // A disabled query is not loading, so an unresolved permission set (or listing) must be.
  const isLoading =
    !ready || runsLoading || agentsLoading || schedulesLoading || orderingRuns.isLoading;
  const error = runsError || agentsError;

  // The greeting is known before any read, and holds a dialog: one element, whatever the body is.
  return (
    <div>
      <DashboardHeader
        firstName={firstName}
        runningCount={running.data?.total ?? (!ready || running.isLoading ? undefined : null)}
      />
      {isLoading ? (
        <DashboardBodySkeleton />
      ) : error ? (
        <ErrorState error={error} />
      ) : (
        <DashboardContent
          {...{
            spanning,
            agents: byLastRun(listedAgents(agents ?? []), orderingRuns.data?.data ?? []),
            agentById: new Map((agents ?? []).map((agent) => [agent.id, agent])),
            runs: runsData?.data ?? [],
            runsTotal: runsData?.total ?? 0,
            schedules: schedules ?? [],
            agentName,
          }}
        />
      )}
    </div>
  );
}
