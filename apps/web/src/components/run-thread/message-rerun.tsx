// SPDX-License-Identifier: Apache-2.0

import { Play } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { EnrichedRun } from "@appstrate/shared-types";
import { useThreadLauncher } from "../../hooks/use-mutations";
import { usePackageDetail } from "../../hooks/use-packages";
import { useWritesInChat } from "../../hooks/use-permissions";
import { useRerun } from "../../hooks/use-rerun";
import { PendingButton } from "../app-ui/pending-button";
import { DisabledReasonTooltip } from "../disabled-reason-tooltip";
import { RunLaunchRecovery } from "../run-launch-recovery";
import { DeedSkeleton } from "../skeleton-line";

/** Sends the last message of a conversation again, as it was: its new run takes the place of `run`. */
export function MessageRerun({ run, packageId }: { run: EnrichedRun; packageId: string }) {
  const { t } = useTranslation("agents");
  const { data: agent, isLoading } = usePackageDetail("agent", packageId);
  const launcher = useThreadLauncher(packageId);
  const { mayRerun, refusal, rerun } = useRerun(run, agent, launcher);
  const writesInChat = useWritesInChat();
  if (!mayRerun || !writesInChat) return null;
  if (isLoading) return <DeedSkeleton className="h-10 w-28 sm:h-9" />;
  if (!agent) return null;
  return (
    <div>
      <DisabledReasonTooltip reason={refusal}>
        <PendingButton
          variant="outline"
          size="sm"
          className="max-sm:h-10"
          pending={launcher.isPending}
          disabled={!!refusal}
          onClick={() => rerun()}
        >
          {!launcher.isPending && <Play className="text-primary" />}
          {t("run.rerun")}
        </PendingButton>
      </DisabledReasonTooltip>
      <RunLaunchRecovery
        launcher={launcher}
        packageId={packageId}
        integrationEntries={agent.dependencies.integrations}
      />
    </div>
  );
}
