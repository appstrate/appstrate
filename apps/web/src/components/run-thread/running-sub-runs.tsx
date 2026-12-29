// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { cn } from "@appstrate/ui/cn";
import { THREAD_WIDTH_CLASS } from "@appstrate/ui/transcript/turn";
import { useRunAgentIdentity } from "../../hooks/use-run-agent-identity";
import { useRunAgentName } from "../../hooks/use-run-agent-name";
import { useGoingSubRuns, type LaunchingRun } from "../../hooks/use-run-in-tree";
import { useRunPageLink } from "../../hooks/use-run-page-href";
import type { TreeRun } from "../../hooks/use-run-tree";
import { AgentLine } from "../agent-line";
import { RunningBand } from "../running-band";

/**
 * The band of the sub-runs of `run`, the thread's last one, while it goes. It lies over the room the
 * thread keeps at its end (`ThreadColumn`): nothing moves as it comes and goes.
 */
export function RunningSubRuns({
  run,
  onSeeAll,
}: {
  run: LaunchingRun;
  /** Opens the panel where its whole tree is; none when its page does not open. */
  onSeeAll: (() => void) | undefined;
}) {
  const { t } = useTranslation("agents");
  const { count, runs } = useGoingSubRuns(run);
  if (count === 0) return null;
  return (
    <div
      className={cn(
        "pointer-events-none absolute inset-x-0 bottom-full mx-auto px-4",
        THREAD_WIDTH_CLASS,
      )}
    >
      <RunningBand
        key={run.id}
        testId="running-sub-runs"
        className="pointer-events-auto"
        count={count}
        runs={runs}
        words={{
          running: t("run.thread.subRunsRunning", { count }),
          seeAll: t("run.thread.subRunsSeeAll", { count }),
        }}
        onSeeAll={onSeeAll}
      >
        {(listed) => <SubRunLines of={run} runs={listed} />}
      </RunningBand>
    </div>
  );
}

function SubRunLines({ of, runs }: { of: LaunchingRun; runs: readonly TreeRun[] }) {
  const spanning = runs.some((run) => run.spaceId !== of.spaceId);
  const agentName = useRunAgentName({ spanning: true });
  const identityOf = useRunAgentIdentity(true);
  const hrefOf = useRunPageLink();
  return runs.map((run) => (
    <AgentLine
      key={run.id}
      run={run}
      names={{ spanning, agentName, identityOf }}
      opening={{ hrefOf }}
      inside={run.origin_run && run.origin_run.id !== of.id ? agentName(run.origin_run) : undefined}
    />
  ));
}
