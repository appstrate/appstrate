// SPDX-License-Identifier: Apache-2.0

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
  // The cards count runs, not the lines above.
  const figures = useFirstRunsPage({
    level: "root",
    everyRun: true,
    fields: ["status"],
    limit: RECENT_RUNS,
    spanning,
  });
  const running = useFirstRunsPage({
    level: "root",
    status: ["running"],
    everyRun: true,
    limit: 1,
    spanning,
  });
  const { data: agents, isLoading: agentsLoading, error: agentsError } = useAgents({ spanning });
  // The same query as the agents above: no second request.
  const agentName = useRunAgentName({ spanning });
  // Their failure is not the dashboard's, but the body waits so nothing reflows from « none ».
  const { data: schedules, isLoading: schedulesLoading } = useAllSchedules({ spanning });
  const firstName = useFirstName();

  // A disabled query is not loading, so an unresolved permission set (or listing) must be.
  const isLoading = !ready || runsLoading || agentsLoading || schedulesLoading;
  const error = runsError || agentsError;

  // The greeting is known before any read: only the body waits.
  if (isLoading)
    return (
      <div>
        <DashboardHeader firstName={firstName} />
        <DashboardBodySkeleton />
      </div>
    );
  if (error) return <ErrorState error={error} />;

  const runs = runsData?.data ?? [];

  const listed = listedAgents(agents ?? []);
  const agentMap = new Map(listed.map((agent) => [agent.id, agent]));

  // Deduplicate runs by packageId (keep first = most recent), limit to 8
  // Only include agents that still exist (agentMap lookup)
  const recentAgentIds: string[] = [];
  const seen = new Set<string>();
  for (const exec of runs) {
    if (!exec.packageId || seen.has(exec.packageId)) continue;
    seen.add(exec.packageId);
    if (agentMap.has(exec.packageId)) {
      recentAgentIds.push(exec.packageId);
    }
    if (recentAgentIds.length >= 8) break;
  }

  const orderedAgents = recentAgentIds
    .map((id) => agentMap.get(id))
    .filter((agent): agent is NonNullable<typeof agent> => Boolean(agent));
  for (const agent of listed) {
    if (!seen.has(agent.id)) orderedAgents.push(agent);
  }

  return (
    <DashboardContent
      {...{
        firstName,
        spanning,
        agents: orderedAgents,
        agentById: new Map((agents ?? []).map((agent) => [agent.id, agent])),
        runs,
        figures: figures.data ?? (figures.isLoading ? undefined : null),
        runningTotal: running.data?.total ?? (running.isLoading ? undefined : null),
        schedules: schedules ?? [],
        agentName,
      }}
    />
  );
}
