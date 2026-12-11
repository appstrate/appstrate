// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { CalendarPlus, SlidersHorizontal, Trash2 } from "lucide-react";
import { usePackageDetail } from "../../hooks/use-packages";
import { agentLaunchRefusal } from "../../hooks/use-agent-readiness";
import { useAgentMemories, useDeleteAgentMemories } from "../../hooks/use-persistence";
import { useDeleteAgentRuns, useRunLauncher } from "../../hooks/use-mutations";
import {
  useAgentLatestRunAcross,
  useAgentRunsInFlightAcross,
} from "../../hooks/use-paginated-runs";
import { usePermissions, useRowSpaceGrants } from "../../hooks/use-permissions";
import { useAgentSpaceAction } from "../../hooks/use-agent-run-space";
import { useOverviewMode } from "../../hooks/use-overview-mode";
import { useActingHold, useSpacesFor } from "../../hooks/use-space-action";
import { useSpaceLabelOf } from "../../hooks/use-spaces";
import { launchFromOptions } from "../../lib/run-launch";
import { ConfirmModal } from "../confirm-modal";
import { RunWithOptionsModal } from "../run-with-options-modal";
import { RunLaunchRecovery } from "../run-launch-recovery";
import { useScheduleCreation } from "./use-schedule-creation";
import { menuSections, type PackageMenuEntry } from "./package-menu";
import { deedEntry, deedOfAction, usePageSpaceDeed, type SpaceDeed } from "../space-deed";

type Confirmation = "clearRuns" | "clearMemories";

/** The title of each confirmation names its act; the button repeats the verb. */
const CONFIRM_TEXT: Record<Confirmation, { title: string; description: string }> = {
  clearRuns: { title: "detail.clearRunsTitle", description: "detail.clearRunsConfirm" },
  clearMemories: {
    title: "detail.clearMemoriesTitle",
    description: "detail.clearMemoriesConfirm",
  },
};

const NO_SPACES: readonly string[] = [];
/** What « Supprimer les runs » asks of a space, all of it. */
const CLEAR_RUNS = ["runs:delete", "runs:read-all"] as const;
const CLEAR_MEMORIES = ["persistence:delete"] as const;

/**
 * The agent Studio page's Actions menu and the dialogs its deeds open: what the agent does in a
 * space (run with options, schedule, clear its runs or memory). What it IS — its versions, export,
 * fork, deletion — is acted on from its sheet. With a space selected every deed acts there; in
 * « Tous les espaces » in the page's space: run and schedule dialogs enter it. The menu is
 * available once the agent detail has loaded.
 */
export function useAgentActions(packageId: string) {
  const { t } = useTranslation(["agents", "common"]);
  const { on: overview } = useOverviewMode();
  const { can } = usePermissions();
  const spaceLabelOf = useSpaceLabelOf();
  const { data: detail } = usePackageDetail("agent", packageId);
  const spaceIds = detail?.space_ids ?? NO_SPACES;
  const deleteRuns = useDeleteAgentRuns(packageId);
  const deleteAllMemories = useDeleteAgentMemories(packageId);
  const launcher = useRunLauncher(packageId);
  // The space a confirmation acts in, kept while its dialog fades out.
  const [confirming, setConfirming] = useState<{
    kind: Confirmation;
    spaceId: string;
  } | null>(null);
  const [runOptionsOpen, setRunOptionsOpen] = useState(false);
  // « Lancer avec options » writes in the space it entered until its dialog, launch and recovery end.
  const runOptionsActing = useActingHold(
    runOptionsOpen || launcher.isPending || launcher.refusal !== null,
  );

  const runSpace = useAgentSpaceAction(packageId, "agents:run", spaceIds);
  const schedule = useScheduleCreation(packageId, detail);

  // « Supprimer les runs » deletes every run of the agent in one space, which the route asks of
  // `runs:delete` and `runs:read-all` there. In the mode: among its readable placements, once
  // it ran somewhere (a space with none answers `deleted_count: 0`); a space with a run in flight
  // is not offered.
  const deleters = useSpacesFor({ permission: "runs:delete" }, detail?.read_space_ids ?? NO_SPACES);
  const grants = useRowSpaceGrants();
  const latestAcross = useAgentLatestRunAcross(packageId, { enabled: overview });
  const inFlightAcross = useAgentRunsInFlightAcross(packageId, { enabled: overview });
  const ran = overview ? (latestAcross.data?.data.length ?? 0) > 0 : !!detail?.last_run;
  const runSpaces = ran
    ? deleters.targets.filter((space) => grants(space.id, "runs:read-all"))
    : [];
  const busy = (spaceId: string) =>
    overview ? inFlightAcross.busyIn(spaceId) : (detail?.running_runs ?? 0) > 0;
  const freeRunSpaces = runSpaces.filter((space) => !busy(space.id));
  const askClearRuns = (spaceId: string) => setConfirming({ kind: "clearRuns", spaceId });
  // A page's space reading the agent's runs and lacking either permission is refused by the role;
  // any other exclusion (no placement read there, a run in flight) keeps « Indisponible dans … ».
  const clearRunsDeed = usePageSpaceDeed(
    freeRunSpaces.length ? freeRunSpaces : runSpaces,
    askClearRuns,
    CLEAR_RUNS,
    detail?.read_space_ids ?? NO_SPACES,
  );
  const clearRuns: SpaceDeed = {
    ...clearRunsDeed,
    disabled: clearRunsDeed.disabled || (runSpaces.length > 0 && freeRunSpaces.length === 0),
  };

  // « Supprimer les mémoires » deletes the archived memories of one space: among those that grant
  // it and hold some, each row naming its space in the mode. Only a page's space holding some is
  // refused by the role.
  const { data: memories } = useAgentMemories(packageId, { spanning: overview });
  const memoryDeleters = useSpacesFor({ permission: "persistence:delete" });
  const memorySpaces = memoryDeleters.targets.filter((space) =>
    (memories ?? []).some((memory) => !overview || memory.spaceId === space.id),
  );
  const clearMemories = usePageSpaceDeed(
    memorySpaces,
    (spaceId) => setConfirming({ kind: "clearMemories", spaceId }),
    CLEAR_MEMORIES,
    (memories ?? []).map((memory) => memory.spaceId),
  );

  if (!detail) return { sections: undefined, deeds: undefined, dialogs: null };

  // Not the full run verdict: the options modal picks the model and the version.
  const refusal = agentLaunchRefusal(detail, { spanning: overview });
  const runBlockedReason = refusal ? t(refusal) : undefined;
  const canRunWithOptions = can("agents:run") && !runBlockedReason;

  const confirm = () => {
    if (!confirming) return;
    const mutation = confirming.kind === "clearRuns" ? deleteRuns : deleteAllMemories;
    mutation.mutate(confirming.spaceId, { onSuccess: () => setConfirming(null) });
  };
  const confirmText = confirming && CONFIRM_TEXT[confirming.kind];
  const confirmSpace = confirming?.spaceId
    ? (spaceLabelOf(confirming.spaceId) ?? confirming.spaceId)
    : "";

  const deeds = {
    // Opened once in the space: the modal reads the agent of the space entered.
    runWithOptions: deedOfAction(runSpace, (lease) => {
      runOptionsActing.hold(lease);
      setRunOptionsOpen(true);
    }),
    addSchedule: schedule.deed,
    clearRuns,
    clearMemories,
  } satisfies Record<string, SpaceDeed>;
  const entries: PackageMenuEntry[] = [
    {
      id: "run-options",
      group: "execution",
      icon: SlidersHorizontal,
      label: t("run.options.menuItem"),
      reason: runBlockedReason,
      ...deedEntry(deeds.runWithOptions),
    },
    {
      id: "schedule",
      group: "execution",
      icon: CalendarPlus,
      label: t("schedule.titleNew"),
      ...deedEntry(deeds.addSchedule),
    },
    {
      id: "clear-runs",
      group: "administration",
      icon: Trash2,
      label: t("detail.clearRuns"),
      destructive: true,
      ...deedEntry(deeds.clearRuns),
    },
    {
      id: "clear-memories",
      group: "administration",
      icon: Trash2,
      label: t("detail.clearMemories"),
      destructive: true,
      ...deedEntry(deeds.clearMemories),
    },
  ];
  const sections = menuSections(entries);

  const dialogs = (
    <>
      <RunWithOptionsModal
        open={runOptionsOpen && canRunWithOptions}
        onClose={() => setRunOptionsOpen(false)}
        agent={detail}
        isPending={launcher.isPending}
        onSubmit={(submit) => launcher.launch(launchFromOptions(submit))}
      />
      {schedule.dialog}
      <RunLaunchRecovery
        launcher={launcher}
        packageId={packageId}
        integrationEntries={detail.dependencies.integrations}
      />
      <ConfirmModal
        open={confirming !== null}
        onClose={() => setConfirming(null)}
        onConfirm={confirm}
        title={confirmText ? t(confirmText.title) : ""}
        description={
          confirmText
            ? t(confirmText.description, { name: detail.display_name, space: confirmSpace })
            : ""
        }
        confirmLabel={t("btn.delete", { ns: "common" })}
        isPending={deleteRuns.isPending || deleteAllMemories.isPending}
      />
    </>
  );

  return { sections, deeds, dialogs };
}
