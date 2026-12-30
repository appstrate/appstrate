// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { TreeRun } from "../hooks/use-run-tree";
import type { RunAgentIdentity } from "../hooks/use-run-agent-identity";
import { formatDateField } from "../lib/format-date";
import { PackageIcon } from "./package-icon";
import { CellIdentity, type RowLink } from "./table-cells";
import { PreviousRunMark } from "./previous-run-mark";
import { RunProvenanceBadges } from "./run-provenance-badges";
import { RunDegradedBadge } from "./run-detail/run-warnings";
import { RunDuration } from "./run-duration";
import { SubRunsPill } from "./sub-runs-pill";
import { shownRunNumber } from "../lib/run-title";

/** What both lines read off a run: a tree's row carries it as a list's does. */
type IdentifiedRun = Pick<
  TreeRun,
  | "id"
  | "packageId"
  | "package_ephemeral"
  | "runNumber"
  | "runOrigin"
  | "status"
  | "metadata"
  | "started_at"
  | "duration"
  | "sub_runs"
  | "previous_response_id"
  | "previous_run"
  | "conversation_id"
  | "message_session_id"
>;

/** The agent's tile leading a run. A phone's table gives its room to the name. */
export const RUN_ROW_MEDIA = "size-8 rounded-lg @max-lg/table:hidden";

/**
 * Which run this is, on two lines (`CellIdentity`), wherever a run is listed: the runs table's
 * « Run » column and the dashboard's `RunRow` draw this same block.
 *
 * With its `agent`: the agent's tile and name, then `#42 · <start> · <duration>` under them.
 * Without (inside one agent, whose name is already the page's): `#42`, then
 * `<start> · <duration>`. Either way the badges explaining an action the run lacks follow the name,
 * then the runs below it (`SubRunsPill`) and the run it continues (`PreviousRunMark`), all shorter
 * on a line with little room.
 */
export function RunIdentity({
  run,
  agent,
  link,
}: {
  run: IdentifiedRun;
  agent?: {
    /** What to call it — see `use-run-agent-name.ts`. */
    name: string;
    /** Its tile — see `use-run-agent-identity.ts`. Absent draws the default tile. */
    identity?: RunAgentIdentity;
  };
  /** Where the line leads. */
  link?: RowLink;
}) {
  const { t } = useTranslation("agents");
  // A run the platform has not numbered (yet) shows no number, never `#?`.
  const shownNumber = shownRunNumber(run);
  const number = shownNumber != null ? `#${shownNumber}` : null;
  const start = run.started_at ? formatDateField(run.started_at) : t("dashboard.runPending");

  return (
    <div className="@container min-w-0 flex-1">
      <CellIdentity
        media={
          agent && (
            <PackageIcon
              type="agent"
              id={run.packageId ?? agent.name}
              name={agent.name}
              icon={agent.identity?.icon}
              color={agent.identity?.color}
              className={RUN_ROW_MEDIA}
            />
          )
        }
        name={agent ? agent.name : (number ?? start)}
        marks={
          <>
            {/* Cut with the name, or a badge, the pill and the mark would leave it no room. */}
            <span className="contents *:min-w-6 *:shrink *:truncate">
              <RunProvenanceBadges run={run} compact />
              <RunDegradedBadge metadata={run.metadata} />
            </span>
            <SubRunsPill subRuns={run.sub_runs} compact />
          </>
        }
        aside={<PreviousRunMark run={run} />}
        link={link}
        detail={agent ? [number, start] : [number && start]}
        detailNodes={[
          // Live while the run goes, absent until it has a figure.
          <RunDuration
            key="duration"
            status={run.status}
            startedAt={run.started_at}
            duration={run.duration}
          />,
        ]}
      />
    </div>
  );
}
