// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { PendingButton } from "@/components/app-ui/pending-button";
import { defaultRunVersion } from "../lib/version-selector";
import { useTranslation } from "react-i18next";
import { Play } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@appstrate/ui/cn";
import { DisabledReasonTooltip } from "./disabled-reason-tooltip";
import { RunModal } from "./run-modal";
import { RunLaunchRecovery } from "./run-launch-recovery";
import { useRunLauncher } from "../hooks/use-mutations";
import { packageDetailQueryOptions, usePackageDetail } from "../hooks/use-packages";
import { useAgentSpaceAction } from "../hooks/use-agent-run-space";
import { useSpacesFor } from "../hooks/use-space-action";
import { ReadSpaceProvider } from "../hooks/read-space";
import { useCurrentSpaceId, useCurrentOrgId } from "../hooks/use-scope";
import { isNeverPublishedForReader } from "../hooks/use-agent-readiness";
import type { AgentDetail } from "@appstrate/shared-types";
import { agentHasInput, runInputOpens } from "../lib/run-input";
import type { LaunchRefusal } from "../lib/run-launch";
import { recoverableInDialog } from "../lib/connection-choice";

const NO_SPACES: readonly string[] = [];

interface RunAgentButtonProps {
  packageId: string;
  /**
   * The spaces the agent runs in: in « Tous les espaces » a click runs at once where one of them
   * lets the reader run it, and asks which where several do.
   */
  spaceIds?: readonly string[];
  /** The agent's name in the space step's title; the detail's, else the package id, by default. */
  displayName?: string;
  /** The agent's home space: the step opens on it (the agent's own page); else on the personal space. */
  ownerSpaceId?: string | null;
  /** When provided, skips the lazy fetch (detail page case). */
  detail?: AgentDetail;
  version?: string;
  disabled?: boolean;
  disabledTitle?: string;
  variant?: "default" | "ghost" | "outline";
  size?: "default" | "sm" | "icon" | "icon-sm";
  className?: string;
  showLabel?: boolean;
  /**
   * The refusal the working space's readiness already gives (`readinessRefusal`): asked before
   * posting, and drawn as a non-blocking badge on the button. Iso with the run-kickoff 409 /
   * MissingConnectionsModal (same server resolver). It does not disable the button: the user can
   * still click Run and recover through the modal.
   */
  knownRefusal?: LaunchRefusal | null;
}

export function RunAgentButton({
  packageId,
  spaceIds = NO_SPACES,
  displayName,
  ownerSpaceId,
  detail: providedDetail,
  version,
  disabled,
  disabledTitle,
  variant = "default",
  size = "default",
  className,
  showLabel = false,
  knownRefusal = null,
}: RunAgentButtonProps) {
  const { t } = useTranslation(["agents", "common"]);
  const qc = useQueryClient();
  const orgId = useCurrentOrgId();
  const workingSpaceId = useCurrentSpaceId();
  const runAction = useAgentSpaceAction(packageId, "agents:run", spaceIds, {
    title: t("runStep.title", { name: displayName ?? providedDetail?.display_name ?? packageId }),
    confirm: t("runStep.confirm"),
    preselect: ownerSpaceId ? "owner" : "personal",
    ownerSpaceId,
    excludedReason: t("runStep.excluded"),
  });
  const canRun = runAction.offered;
  // A reader who runs agents somewhere sees a blocked button with its reason, even where this
  // agent runs in none of the spaces offered.
  const runsAgents = useSpacesFor({ permission: "agents:run" }).offered;
  // A row not of the working space: the detail query below reads the working space, so nothing
  // it holds is this row's until a click enters the row's space.
  const elsewhere = spaceIds.length > 0 && !spaceIds.includes(workingSpaceId ?? "");
  const launcher = useRunLauncher(packageId);
  const [inputOpen, setInputOpen] = useState(false);
  // The space the last click acts in: its input form and its launch name it.
  const [target, setTarget] = useState<string | null>(null);

  // Skip the fetch when the parent already provided the detail (detail page
  // case). Otherwise a click fetches on demand in `handleClick`: list pages
  // render N of these buttons, and fetching every detail on mount is an N+1.
  const { data: fetchedHere, isFetching: fetchingHere } = usePackageDetail(
    "agent",
    providedDetail ? undefined : packageId,
    { enabled: inputOpen },
  );
  const fetchedDetail = elsewhere ? undefined : fetchedHere;
  const isFetching = !elsewhere && fetchingHere;

  const detail: AgentDetail | undefined = providedDetail ?? fetchedDetail;
  // Draft for whoever authors the package, no selector at all for everyone
  // else — see `defaultRunVersion`.
  const runVersion = version ?? defaultRunVersion(detail?.home_writable);

  /** Start the run in `spaceId`: the input modal when the agent declares input, else fire directly. */
  const startRun = (
    agentDetail: AgentDetail,
    spaceId: string,
    refused: LaunchRefusal | null = null,
  ) => {
    // The deferred-fetch path reaches here with a detail the disabled state
    // never saw (list pages render this button without one). Same verdict,
    // said the same way, rather than a 404 toast that names no cause.
    if (isNeverPublishedForReader(agentDetail)) {
      toast.error(t("detail.titleNeverPublished"));
      return;
    }
    const plain = !agentHasInput(agentDetail);
    const launch = { version: version ?? defaultRunVersion(agentDetail.home_writable) };
    // The held verdict is raised only where the dialog can act on it. Otherwise the launch goes
    // out, so the server answers with a fresh verdict and its 409 opens the same dialog.
    if (refused && recoverableInDialog(refused.errors)) {
      launcher.ask(refused, plain ? launch : () => setInputOpen(true), spaceId);
      return;
    }
    if (plain) {
      launcher.launch(launch, spaceId);
      return;
    }
    setInputOpen(true);
  };

  const handleClick = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();

    // Runs in the space the action acts in: every request `start` sends names it.
    runAction.run(start);
  };

  const start = (spaceId: string) => {
    setTarget(spaceId);
    const inTarget = packageDetailQueryOptions("agent", { orgId, spaceId }, packageId);
    // The target's own: the one held when it is the working space, else the one read for it.
    const known =
      spaceId === workingSpaceId ? detail : qc.getQueryData<AgentDetail>(inTarget.queryKey);
    if (known) {
      // The known verdict was read in the working space: a click acting in another asks the launch.
      startRun(known, spaceId, spaceId === workingSpaceId ? knownRefusal : null);
      return;
    }
    // Deferred fetch, on the key the detail query reads in the target space — `isFetching`
    // drives the pending spinner meanwhile.
    qc.fetchQuery(inTarget).then(
      (fetched) => startRun(fetched, spaceId),
      () => toast.error(t("error.generic", { ns: "common" })),
    );
  };

  const runLabel = t("detail.run");

  const neverPublished = isNeverPublishedForReader(detail);
  const inputShown = runInputOpens({
    requested: inputOpen,
    disabled: !!disabled,
    canRun,
    detail,
  });
  const isPending = isFetching || runAction.entering || launcher.isPending;
  const isDisabled = disabled || isPending || neverPublished || !runAction.ready;
  const blockedTitle =
    disabled && disabledTitle
      ? disabledTitle
      : neverPublished
        ? t("detail.titleNeverPublished")
        : null;

  if (!canRun && !(runsAgents && disabled && blockedTitle)) return null;

  // Non-blocking warning dot — surfaced when integration connections aren't
  // ready, but the button stays clickable (recovery via MissingConnectionsModal).
  const warningDot =
    knownRefusal !== null ? (
      <span
        className="absolute -top-1 -right-1 flex size-3"
        data-testid="run-connection-warning"
        title={t("detail.connectionWarning")}
      >
        <span className="bg-warning ring-background size-3 rounded-full ring-2" />
      </span>
    ) : null;

  return (
    <>
      <DisabledReasonTooltip reason={blockedTitle}>
        <PendingButton
          variant={variant}
          size={size}
          className={cn("relative", className)}
          data-testid="run-agent-button"
          onClick={handleClick}
          pending={isPending}
          disabled={isDisabled}
          title={blockedTitle ? undefined : runLabel}
          aria-label={showLabel ? undefined : runLabel}
        >
          {!isPending && (
            <Play className={cn(showLabel && variant === "outline" && "text-primary")} />
          )}
          {showLabel && runLabel}
          {warningDot}
        </PendingButton>
      </DisabledReasonTooltip>
      {runAction.step}

      {detail && (
        <ReadSpaceProvider spaceId={target ?? workingSpaceId}>
          <RunModal
            open={inputShown}
            onClose={() => setInputOpen(false)}
            agent={detail}
            onSubmit={(input) => launcher.launch({ input, version: runVersion }, target)}
            isPending={launcher.isPending}
          />
        </ReadSpaceProvider>
      )}

      <RunLaunchRecovery
        launcher={launcher}
        packageId={packageId}
        integrationEntries={detail?.dependencies.integrations}
      />
    </>
  );
}
