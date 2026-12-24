// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import type { AgentDetail } from "@appstrate/shared-types";
import { RunModal } from "../components/run-modal";
import { RunLaunchRecovery } from "../components/run-launch-recovery";
import { defaultRunVersion } from "../lib/version-selector";
import { agentHasInput, runInputOpens } from "../lib/run-input";
import type { LaunchRefusal } from "../lib/run-launch";
import { recoverableInDialog } from "../lib/connection-choice";
import { isNeverPublishedForReader } from "./use-agent-readiness";
import { useAgentSpaceAction } from "./use-agent-run-space";
import { useRunLauncher } from "./use-mutations";
import { packageDetailQueryOptions, usePackageDetail } from "./use-packages";
import { ReadSpaceProvider } from "./read-space";
import { useCurrentOrgId, useCurrentSpaceId } from "./use-scope";
import { useSpacesFor } from "./use-space-action";

const NO_SPACES: readonly string[] = [];

/** The agent « Lancer » launches, and what its page already knows of it. */
export interface AgentLaunch {
  packageId: string;
  /** The spaces the agent runs in: a click asks which where several let the reader run it. */
  spaceIds?: readonly string[];
  /** The agent's name in the space step's title; the detail's, else the package id, by default. */
  displayName?: string;
  /** The agent's home space: the step opens on it (the agent's own page); else on the personal space. */
  ownerSpaceId?: string | null;
  /** When provided, skips the lazy fetch (detail page case). */
  detail?: AgentDetail;
  disabled?: boolean;
  disabledTitle?: string;
  /**
   * The refusal the working space's readiness already gives (`readinessRefusal`), as the launch's 409
   * would: asked before posting, and a badge on the button, which stays enabled for the click to
   * recover through the modal.
   */
  knownRefusal?: LaunchRefusal | null;
}

/**
 * « Lancer »: what a button or a menu entry needs to launch an agent, its input form, its space
 * step and the recovery of a refused launch included (`dialogs`, drawn beside the trigger).
 */
export function useAgentRun({
  packageId,
  spaceIds = NO_SPACES,
  displayName,
  ownerSpaceId,
  detail: providedDetail,
  disabled,
  disabledTitle,
  knownRefusal = null,
}: AgentLaunch) {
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

  // Given by the page, or fetched at the click: a list draws many of these buttons.
  const { data: fetchedHere, isFetching: fetchingHere } = usePackageDetail(
    "agent",
    providedDetail ? undefined : packageId,
    { enabled: inputOpen },
  );
  const fetchedDetail = elsewhere ? undefined : fetchedHere;
  const isFetching = !elsewhere && fetchingHere;

  const detail: AgentDetail | undefined = providedDetail ?? fetchedDetail;
  const runVersion = defaultRunVersion(detail?.home_writable);

  /** Start the run in `spaceId`: the input modal when the agent declares input, else fire directly. */
  const startRun = (
    agentDetail: AgentDetail,
    spaceId: string,
    refused: LaunchRefusal | null = null,
  ) => {
    // A list's button never saw this detail: name the cause here, not in a 404 toast.
    if (isNeverPublishedForReader(agentDetail)) {
      toast.error(t("detail.titleNeverPublished"));
      return;
    }
    const plain = !agentHasInput(agentDetail);
    const launch = { version: defaultRunVersion(agentDetail.home_writable) };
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

  const startIn = (spaceId: string) => {
    setTarget(spaceId);
    const inTarget = packageDetailQueryOptions("agent", { orgId, spaceId }, packageId);
    const known =
      spaceId === workingSpaceId ? detail : qc.getQueryData<AgentDetail>(inTarget.queryKey);
    if (known) {
      // The known verdict was read in the working space: a click acting in another asks the launch.
      startRun(known, spaceId, spaceId === workingSpaceId ? knownRefusal : null);
      return;
    }
    // On the key the detail query reads, whose `isFetching` drives the spinner meanwhile.
    qc.fetchQuery(inTarget).then(
      (fetched) => startRun(fetched, spaceId),
      () => toast.error(t("error.generic", { ns: "common" })),
    );
  };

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

  return {
    offered: canRun || (runsAgents && !!disabled && !!blockedTitle),
    start: () => runAction.run(startIn),
    pending: isPending,
    disabled: isDisabled,
    blockedReason: blockedTitle,
    dialogs: (
      <>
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
    ),
  };
}
