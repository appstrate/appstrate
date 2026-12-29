// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { TreeRun } from "../hooks/use-run-tree";
import type { RunAgentIdentity } from "../hooks/use-run-agent-identity";
import { formatDateField } from "../lib/format-date";
import { PackageIcon } from "./package-icon";
import { CellIdentity } from "./table-cells";
import { RunProvenanceBadges } from "./run-provenance-badges";
import { RunDegradedBadge } from "./run-detail/run-warnings";
import { RunDuration } from "./run-duration";
import { ExchangePill } from "./exchange-pill";
import { SubRunsPill } from "./sub-runs-pill";
import { isConversationLine, type ConversationLine } from "../lib/run-conversation";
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
> &
  ConversationLine;

/** The agent's tile leading a run. A phone's table gives its room to the name. */
export const RUN_ROW_MEDIA = "size-8 rounded-lg @max-lg/table:hidden";

/**
 * Which run this is, on two lines (`CellIdentity`), wherever a run is listed: the runs table's
 * « Run » column and the dashboard's `RunRow` draw this same block.
 *
 * With its `agent`: the agent's tile and name, then `#42 · <start> · <duration>` under them.
 * Without (inside one agent, whose name is already the page's): `#42`, then
 * `<start> · <duration>`. With `conversation`, what it is called leads, and the number
 * is under it unless it says it. Whichever leads, the badges explaining an action the run lacks follow the name,
 * then the runs below it (`SubRunsPill`) or, on the line of an exchange, those it holds
 * (`ExchangePill`), all shorter on a line with little room.
 */
export function RunIdentity({
  run,
  agent,
  conversation,
}: {
  run: IdentifiedRun;
  agent?: {
    /** What to call it — see `use-run-agent-name.ts`. */
    name: string;
    /** Its tile — see `use-run-agent-identity.ts`. Absent draws the default tile. */
    identity?: RunAgentIdentity;
  };
  /** What the conversation the line stands for is called (`conversationName`). */
  conversation?: string;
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
        name={conversation ?? agent?.name ?? number ?? start}
        marks={
          <>
            <RunProvenanceBadges run={run} compact />
            <RunDegradedBadge metadata={run.metadata} />
            {isConversationLine(run) ? (
              <ExchangePill run={run} />
            ) : (
              <SubRunsPill subRuns={run.sub_runs} beside="short" />
            )}
          </>
        }
        detail={
          conversation !== undefined
            ? [run.conversation?.title ? number : null, start]
            : agent
              ? [number, start]
              : [number && start]
        }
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
