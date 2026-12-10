// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { PendingButton } from "@/components/app-ui/pending-button";
import { defaultRunVersion } from "../lib/version-selector";
import { useTranslation } from "react-i18next";
import { Play } from "lucide-react";
import { toast } from "sonner";
import { ButtonGroup } from "@appstrate/ui/components/button-group";
import { cn } from "@appstrate/ui/cn";
import { DisabledReasonTooltip } from "./disabled-reason-tooltip";
import { PageSpacePicker } from "./page-space-picker";
import { RunModal } from "./run-modal";
import { RunLaunchRecovery } from "./run-launch-recovery";
import { useRunLauncher } from "../hooks/use-mutations";
import { packageDetailQueryOptions, usePackageDetail } from "../hooks/use-packages";
import { useAgentSpaceAction } from "../hooks/use-agent-run-space";
import { useSpacesFor } from "../hooks/use-space-action";
import { usePageSpace } from "../hooks/use-page-space";
import { useCurrentSpaceId } from "../hooks/use-current-space";
import { useCurrentOrgId } from "../hooks/use-org";
import { spaceStore } from "../stores/space-store";
import { isNeverPublishedForReader } from "../hooks/use-agent-readiness";
import type { AgentDetail } from "@appstrate/shared-types";
import { agentHasInput, runInputOpens } from "../lib/run-input";
import type { LaunchRefusal } from "../lib/run-launch";

const NO_SPACES: readonly string[] = [];

interface RunAgentButtonProps {
  packageId: string;
  /** The spaces the agent runs in: in « Tous les espaces » a click enters the page's space, if among them. */
  spaceIds?: readonly string[];
  /** The left half of a split button with the page's space picker (the agent's page); a card has none. */
  picker?: boolean;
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
   * Render a non-blocking orange badge on the button when the agent's
   * integration connections are not ready for a run. Iso with the run-kickoff
   * 409 / MissingConnectionsModal (same server resolver), read from the
   * agent's diagnostics. Does NOT disable the button: the user can
   * still click Run and recover through the modal.
   */
  connectionWarning?: boolean;
  /**
   * The refusal a launch in the working space would answer, already known from its readiness
   * (`readinessRefusal`). A click opens the recovery with it, before the input form and without
   * posting; answering it carries on. Absent where no verdict was read: the launch asks.
   */
  knownRefusal?: LaunchRefusal | null;
}

export function RunAgentButton({
  packageId,
  spaceIds = NO_SPACES,
  picker = false,
  detail: providedDetail,
  version,
  disabled,
  disabledTitle,
  variant = "default",
  size = "default",
  className,
  showLabel = false,
  connectionWarning = false,
  knownRefusal = null,
}: RunAgentButtonProps) {
  const { t } = useTranslation(["agents", "common"]);
  const qc = useQueryClient();
  const orgId = useCurrentOrgId();
  const workingSpaceId = useCurrentSpaceId();
  const runAction = useAgentSpaceAction(packageId, "agents:run", spaceIds);
  const pageSpaces = usePageSpace().spaces;
  // A row's button runs in the page's space or not at all; the page's own greys until it can.
  const canRun = runAction.offered && (picker || runAction.ready);
  // A reader who runs agents somewhere sees a blocked button with its reason, even where this
  // agent runs in none of the spaces offered.
  const runsAgents = useSpacesFor({ permission: "agents:run" }).offered;
  // A row not of the working space: the detail query below reads the working space, so nothing
  // it holds is this row's until a click enters the row's space.
  const elsewhere = spaceIds.length > 0 && !spaceIds.includes(workingSpaceId ?? "");
  const launcher = useRunLauncher(packageId);
  const [inputOpen, setInputOpen] = useState(false);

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

  /**
   * Start the run: open the input modal when the agent declares input, else fire directly.
   * `refused`: the verdict known for this space, asked first and carried on once answered.
   */
  const startRun = (agentDetail: AgentDetail, refused: LaunchRefusal | null = null) => {
    // The deferred-fetch path reaches here with a detail the disabled state
    // never saw (list pages render this button without one). Same verdict,
    // said the same way, rather than a 404 toast that names no cause.
    if (isNeverPublishedForReader(agentDetail)) {
      toast.error(t("detail.titleNeverPublished"));
      return;
    }
    const plain = !agentHasInput(agentDetail);
    const launch = { version: version ?? defaultRunVersion(agentDetail.home_writable) };
    if (refused) {
      launcher.ask(refused, plain ? launch : () => setInputOpen(true));
      return;
    }
    if (plain) {
      launcher.launch(launch);
      return;
    }
    setInputOpen(true);
  };

  const handleClick = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();

    // Runs in the space the action entered: the requests `start` sends read it when they leave.
    runAction.run(start);
  };

  const start = () => {
    const target = spaceStore.getState().id;
    const inTarget = packageDetailQueryOptions("agent", { orgId, spaceId: target }, packageId);
    // The target's own: the one held when it is the working space, else the one read on entering it.
    const known =
      target === workingSpaceId ? detail : qc.getQueryData<AgentDetail>(inTarget.queryKey);
    if (known) {
      // The known verdict was read in the working space: a click entering another asks the launch.
      startRun(known, target === workingSpaceId ? knownRefusal : null);
      return;
    }
    // Deferred fetch, on the key the detail query reads in the target space — `isFetching`
    // drives the pending spinner meanwhile.
    qc.fetchQuery(inTarget).then(startRun, () => toast.error(t("error.generic", { ns: "common" })));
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
        : runAction.reason;

  if (!canRun && !(runsAgents && disabled && blockedTitle)) return null;
  const split = picker && runAction.on && pageSpaces.length > 0;

  // Non-blocking warning dot — surfaced when integration connections aren't
  // ready, but the button stays clickable (recovery via MissingConnectionsModal).
  const warningDot = connectionWarning ? (
    <span
      className="absolute -top-1 -right-1 flex size-3"
      data-testid="run-connection-warning"
      title={t("detail.connectionWarning")}
    >
      <span className="bg-warning ring-background size-3 rounded-full ring-2" />
    </span>
  ) : null;

  const runButton = (
    <DisabledReasonTooltip reason={blockedTitle}>
      <PendingButton
        variant={variant}
        size={size}
        className={cn("relative", className)}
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
  );

  return (
    <>
      {split ? (
        <ButtonGroup seamless>
          {runButton}
          <PageSpacePicker />
        </ButtonGroup>
      ) : (
        runButton
      )}

      {detail && (
        <RunModal
          open={inputShown}
          onClose={() => setInputOpen(false)}
          agent={detail}
          onSubmit={(input) => launcher.launch({ input, version: runVersion })}
          isPending={launcher.isPending}
        />
      )}

      <RunLaunchRecovery
        launcher={launcher}
        packageId={packageId}
        integrationEntries={detail?.dependencies.integrations}
      />
    </>
  );
}
