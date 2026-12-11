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
import { SpaceChoiceDropdown } from "./space-choice-menu";
import { RunModal } from "./run-modal";
import { RunLaunchRecovery } from "./run-launch-recovery";
import { useRunLauncher } from "../hooks/use-mutations";
import { packageDetailQueryOptions, usePackageDetail } from "../hooks/use-packages";
import { useAgentSpaceAction } from "../hooks/use-agent-run-space";
import { useActingHold, useSpacesFor, type ActingLease } from "../hooks/use-space-action";
import { usePageSpace } from "../hooks/use-page-space";
import { useCurrentSpaceId } from "../hooks/use-current-space";
import { useCurrentOrgId } from "../hooks/use-org";
import { currentRequestScope } from "../lib/request-scope";
import { isNeverPublishedForReader } from "../hooks/use-agent-readiness";
import { isOwnPersonalSpace } from "../lib/own-personal-space";
import type { AgentDetail } from "@appstrate/shared-types";
import { agentHasInput, runInputOpens } from "../lib/run-input";
import type { LaunchRefusal } from "../lib/run-launch";
import { recoverableInDialog } from "../lib/connection-choice";

const NO_SPACES: readonly string[] = [];

interface RunAgentButtonProps {
  packageId: string;
  /** The spaces the agent runs in: in « Tous les espaces » a click enters the page's space, if among them. */
  spaceIds?: readonly string[];
  /** The left half of a split button with the page's space picker (the agent's page); a card has none. */
  picker?: boolean;
  /**
   * In « Tous les espaces », the button names its own space among the agent's instead of the
   * page's: it runs at once where one space runs the agent, and asks which where several do
   * (the dashboard's cards, whose page has no space of its own).
   */
  asksSpace?: boolean;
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
  picker = false,
  asksSpace = false,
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
  const runAction = useAgentSpaceAction(packageId, "agents:run", spaceIds);
  const pageSpaces = usePageSpace().spaces;
  // Its own space: the spaces running the agent, the reader's personal one first.
  const own = asksSpace && runAction.spanning;
  const ownSpaces = own
    ? [...runAction.targets].sort(
        (a, b) => Number(isOwnPersonalSpace(b)) - Number(isOwnPersonalSpace(a)),
      )
    : [];
  const ready = own || runAction.ready;
  // A row's button runs in the page's space or not at all; the page's own greys until it can.
  const canRun = runAction.offered && (picker || ready);
  // A reader who runs agents somewhere sees a blocked button with its reason, even where this
  // agent runs in none of the spaces offered.
  const runsAgents = useSpacesFor({ permission: "agents:run" }).offered;
  // A row not of the working space: the detail query below reads the working space, so nothing
  // it holds is this row's until a click enters the row's space.
  const elsewhere = spaceIds.length > 0 && !spaceIds.includes(workingSpaceId ?? "");
  const launcher = useRunLauncher(packageId);
  const [inputOpen, setInputOpen] = useState(false);
  // Reading the target's detail before the launch: part of the action's flow.
  const [starting, setStarting] = useState(false);
  // The space the action entered stays the write target until its flow ends: the input form, the
  // launch, its recovery (a connection made there is made in that space).
  const acting = useActingHold(
    starting || inputOpen || launcher.isPending || launcher.refusal !== null,
  );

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

  /** Start the run: the input modal when the agent declares input, else fire directly. */
  const startRun = (agentDetail: AgentDetail, refused: LaunchRefusal | null = null) => {
    // The deferred-fetch path reaches here with a detail the disabled state
    // never saw (list pages render this button without one). Same verdict,
    // said the same way, rather than a 404 toast that names no cause.
    if (isNeverPublishedForReader(agentDetail)) {
      toast.error(t("detail.titleNeverPublished"));
      acting.release();
      return;
    }
    const plain = !agentHasInput(agentDetail);
    const launch = { version: version ?? defaultRunVersion(agentDetail.home_writable) };
    // The held verdict is raised only where the dialog can act on it. Otherwise the launch goes
    // out, so the server answers with a fresh verdict and its 409 opens the same dialog.
    if (refused && recoverableInDialog(refused.errors)) {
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
    if (!own) runAction.run(start);
    else if (ownSpaces.length === 1) runAction.runIn(ownSpaces[0]!.id, start);
  };

  const start = (lease: ActingLease) => {
    acting.hold(lease);
    const target = currentRequestScope("write").spaceId;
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
    setStarting(true);
    qc.fetchQuery(inTarget)
      .then(startRun, () => toast.error(t("error.generic", { ns: "common" })))
      .finally(() => setStarting(false));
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
  const isDisabled = disabled || isPending || neverPublished || !ready;
  const blockedTitle =
    disabled && disabledTitle
      ? disabledTitle
      : neverPublished
        ? t("detail.titleNeverPublished")
        : own
          ? null
          : runAction.reason;
  // Several spaces run the agent: the button opens the menu of them, a pick runs there.
  const spaceChoice =
    ownSpaces.length > 1
      ? {
          label: t("detail.runIn"),
          spaces: ownSpaces,
          onPick: (spaceId: string) => runAction.runIn(spaceId, start),
        }
      : undefined;

  if (!canRun && !(runsAgents && disabled && blockedTitle)) return null;
  const split = picker && runAction.spanning && pageSpaces.length > 0;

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

  const runButton = (
    <DisabledReasonTooltip reason={blockedTitle}>
      <SpaceChoiceDropdown choice={spaceChoice}>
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
      </SpaceChoiceDropdown>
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
