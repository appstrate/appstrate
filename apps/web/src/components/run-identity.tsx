// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { TreeRun } from "../hooks/use-run-tree";
import type { RunAgentIdentity } from "../hooks/use-run-agent-identity";
import { formatDateField } from "../lib/format-date";
import { PackageIcon } from "./package-icon";
import { RunProvenanceBadges } from "./run-provenance-badges";
import { RunDegradedBadge } from "./run-detail/run-warnings";
import { RunDuration } from "./run-duration";
import { SubRunsPill } from "./sub-runs-pill";
import { shownRunNumber } from "../lib/run-title";

/** What both lines read off a run: a tree's row carries it as a list's does. */
type IdentifiedRun = Pick<
  TreeRun,
  | "packageId"
  | "package_ephemeral"
  | "runNumber"
  | "runOrigin"
  | "status"
  | "metadata"
  | "started_at"
  | "duration"
  | "sub_runs"
>;

/**
 * Which run this is, on two lines, wherever a run is listed: the runs table's
 * « Run » column and the dashboard's `RunRow` draw this same block.
 *
 * With its `agent`: the agent's tile and name, then `#42 · <start> · <duration>`
 * under them. Without (inside one agent, whose name is already the page's):
 * `#42`, then `<start> · <duration>`. Either way the badges explaining an action
 * the run lacks sit on the first line, then the runs below it (`SubRunsPill`); under a 32rem
 * container (`@lg`) they wrap under the name instead of crushing it.
 */
export function RunIdentity({
  run,
  agent,
}: {
  run: IdentifiedRun;
  agent?: {
    /** What to call it — see `use-run-agent-name.ts`. */
    name: string;
    /** Its tile — see `use-run-agent-identity.ts`. Absent draws the default tile. */
    identity?: RunAgentIdentity;
  };
}) {
  const { t } = useTranslation("agents");
  // A run the platform has not numbered (yet) shows no number, never `#?`.
  const shownNumber = shownRunNumber(run);
  const number = shownNumber != null ? `#${shownNumber}` : null;
  const start = run.started_at ? formatDateField(run.started_at) : t("dashboard.runPending");
  const title = agent ? agent.name : (number ?? start);
  const subtitle = (agent ? [number, start] : [number && start]).filter(Boolean).join(" · ");

  return (
    <div className="flex min-w-0 flex-1 items-center gap-3">
      {agent && (
        <PackageIcon
          type="agent"
          id={run.packageId ?? agent.name}
          name={agent.name}
          icon={agent.identity?.icon}
          color={agent.identity?.color}
          className="size-8 rounded-lg"
        />
      )}
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 @lg:flex-nowrap">
          <span className="truncate text-sm font-medium">{title}</span>
          <RunProvenanceBadges run={run} />
          <RunDegradedBadge metadata={run.metadata} />
          <SubRunsPill subRuns={run.sub_runs} />
        </div>
        <p className="text-muted-foreground mt-0.5 truncate text-xs">
          {subtitle}
          {/* Live while the run goes, absent until it has a figure: the
              separator belongs to the duration, so it never dangles. */}
          <RunDuration
            status={run.status}
            startedAt={run.started_at}
            duration={run.duration}
            className={subtitle ? "before:content-['_·_']" : undefined}
          />
        </p>
      </div>
    </div>
  );
}
