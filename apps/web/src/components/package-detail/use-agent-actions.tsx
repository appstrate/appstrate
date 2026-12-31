// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { CalendarPlus, MessageSquare, SlidersHorizontal, Trash2 } from "lucide-react";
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
import { useMessageSpace } from "../../hooks/use-message-space";
import { useSpansSpaces } from "../../hooks/use-spans-spaces";
import { useSpacesFor } from "../../hooks/use-space-action";
import { ReadSpaceProvider } from "../../hooks/read-space";
import { useCurrentSpaceId, useStudioPath, useStudioSpace } from "../../hooks/use-scope";
import { useSpaceLabelOf } from "../../hooks/use-spaces";
import { chatAgentRest } from "../../lib/addresses";
import { launchFromOptions } from "../../lib/run-launch";
import { ConfirmModal } from "../confirm-modal";
import { RunWithOptionsModal } from "../run-with-options-modal";
import { RunLaunchRecovery } from "../run-launch-recovery";
import { useScheduleCreation } from "./use-schedule-creation";
import { placementEntries, usePlacementDeeds } from "./use-placement-deeds";
import { offHere } from "../../lib/package-availability";
import { usePackageEntries } from "./use-package-entries";
import { menuSections, type PackageMenuEntry } from "./package-menu";
import { deedEntry, deedOfAction, spacesDeed, type SpaceDeed } from "../space-deed";
import { SpaceField, type StepChoiceSpace } from "../space-step-dialog";

type Confirmation = "clearRuns" | "clearMemories";

/**
 * The title of each confirmation names its act; the button repeats the verb. The description names
 * the space it acts in, or points to the field that asks for it (`asking`).
 */
const CONFIRM_TEXT: Record<Confirmation, { title: string; description: string; asking: string }> = {
  clearRuns: {
    title: "detail.clearRunsTitle",
    description: "detail.clearRunsConfirm",
    asking: "clearStep.runs",
  },
  clearMemories: {
    title: "detail.clearMemoriesTitle",
    description: "detail.clearMemoriesConfirm",
    asking: "clearStep.memories",
  },
};

const NO_SPACES: readonly string[] = [];

/**
 * The agent Studio page's Actions menu and the dialogs its deeds open: « Voir le package », then
 * what the agent does in a space (run with options, discuss in the chat, schedule, activate or
 * deactivate, clear its runs or memory; spec §6.2). What it IS — its versions, export, fork,
 * deletion — is acted on from its sheet. With a space selected every deed acts there. In « Tous les
 * espaces » the space is asked at click: a step before the chat, the run-options and schedule
 * dialogs, a field in the confirmation of a deletion; « Activer » / « Désactiver » give way to
 * « Gérer l'accès » (the sheet's « Accès »).
 * Off here, « Activer » is the page's band's (`PackageOffHereAlert`), not the menu's.
 * The menu is available once the agent detail has loaded.
 */
export function useAgentActions(packageId: string) {
  const { t } = useTranslation(["agents", "common"]);
  const spanning = useSpansSpaces();
  const { can } = usePermissions();
  const spaceLabelOf = useSpaceLabelOf();
  const { data: detail } = usePackageDetail("agent", packageId);
  const packageEntries = usePackageEntries(packageId);
  const spaceIds = detail?.space_ids ?? NO_SPACES;
  const deleteRuns = useDeleteAgentRuns(packageId);
  const deleteAllMemories = useDeleteAgentMemories(packageId);
  const [runOptionsOpen, setRunOptionsOpen] = useState(false);
  const launcher = useRunLauncher(packageId, () => setRunOptionsOpen(false));
  // A confirmation: the spaces it may act in and the one chosen (the only one, else asked in the
  // dialog, unselected for a destructive act); kept while its dialog fades out.
  const [confirming, setConfirming] = useState<{
    kind: Confirmation;
    spaces: readonly StepChoiceSpace[];
    spaceId: string | null;
  } | null>(null);
  // The space « Lancer avec options » acts in: its dialog reads there and its launch names it.
  const workingSpaceId = useCurrentSpaceId();
  const [runOptionsSpace, setRunOptionsSpace] = useState<string | null>(null);

  const placement = usePlacementDeeds(packageId, detail ? offHere(detail) : null);

  const runSpace = useAgentSpaceAction(packageId, "agents:run", spaceIds, {
    title: t("optionsStep.title", { name: detail?.display_name ?? packageId }),
    confirm: t("optionsStep.confirm"),
    ownerSpaceId: detail?.home_space_id,
    excludedReason: t("optionsStep.excluded"),
  });
  const schedule = useScheduleCreation(packageId, detail);
  const messageSpace = useMessageSpace();
  const navigate = useNavigate();
  const studio = useStudioPath();
  const space = useStudioSpace();

  // « Supprimer les runs » deletes every run of the agent in one space, which the route asks of
  // `runs:delete` and `runs:read-all` there. Across spaces: among its readable placements, once
  // it ran somewhere (a space with none answers `deleted_count: 0`); a space with a run in flight
  // is not offered.
  const deleters = useSpacesFor({ permission: "runs:delete" }, detail?.read_space_ids ?? NO_SPACES);
  const grants = useRowSpaceGrants();
  const latestAcross = useAgentLatestRunAcross(packageId, { enabled: spanning });
  const inFlightAcross = useAgentRunsInFlightAcross(packageId, { enabled: spanning });
  const ran = spanning ? (latestAcross.data?.data.length ?? 0) > 0 : !!detail?.last_run;
  const runSpaces = ran
    ? deleters.targets.filter((space) => grants(space.id, "runs:read-all"))
    : [];
  const busy = (spaceId: string) =>
    spanning ? inFlightAcross.busyIn(spaceId) : (detail?.running_runs ?? 0) > 0;
  const freeRunSpaces = runSpaces.filter((space) => !busy(space.id));
  // Spaces with a run in flight are left out of the field; when every one has, the deed stays
  // offered and greyed.
  const askConfirm = (kind: Confirmation) => (spaces: readonly StepChoiceSpace[]) =>
    setConfirming({ kind, spaces, spaceId: spaces.length === 1 ? spaces[0]!.id : null });
  const clearRunsDeed = spacesDeed(
    freeRunSpaces.length ? freeRunSpaces : runSpaces,
    askConfirm("clearRuns"),
  );
  const clearRuns: SpaceDeed = {
    ...clearRunsDeed,
    disabled: clearRunsDeed.disabled || (runSpaces.length > 0 && freeRunSpaces.length === 0),
  };

  // « Supprimer les mémoires » deletes the archived memories of one space: among those that grant
  // it and hold some.
  const { data: memories } = useAgentMemories(packageId, { spanning });
  const memoryDeleters = useSpacesFor({ permission: "persistence:delete" });
  const memorySpaces = memoryDeleters.targets.filter((space) =>
    (memories ?? []).some((memory) => !spanning || memory.spaceId === space.id),
  );
  const clearMemories = spacesDeed(memorySpaces, askConfirm("clearMemories"));

  if (!detail) return { sections: undefined, deeds: undefined, dialogs: null };

  // Not the full run verdict: the options modal picks the model and the version.
  const refusal = agentLaunchRefusal(detail, { spanning });
  const runBlockedReason = refusal ? t(refusal) : undefined;
  const canRunWithOptions = can("agents:run") && !runBlockedReason;

  // The server names no space to who does not write in the chat.
  const messageSpaceIds = (detail.message_space_ids ?? NO_SPACES).filter(
    (spaceId) => spanning || spaceId === workingSpaceId,
  );
  const discuss = () =>
    messageSpace.choose({
      agentName: detail.display_name ?? packageId,
      spaceIds: messageSpaceIds,
      opensOn: detail.home_space_id,
      onPick: (spaceId) => {
        if (space) void navigate(studio(chatAgentRest(packageId, spaceId, space)));
      },
    });

  const confirm = () => {
    if (!confirming?.spaceId) return;
    const mutation = confirming.kind === "clearRuns" ? deleteRuns : deleteAllMemories;
    mutation.mutate(confirming.spaceId, { onSuccess: () => setConfirming(null) });
  };
  const confirmText = confirming && CONFIRM_TEXT[confirming.kind];
  const asksSpace = !!confirming && spanning && confirming.spaces.length > 1;
  const confirmSpace = confirming?.spaceId
    ? (spaceLabelOf(confirming.spaceId) ?? confirming.spaceId)
    : "";

  const deeds = {
    // Opened in the space it acts in: the modal reads the agent there.
    runWithOptions: deedOfAction(runSpace, (spaceId) => {
      setRunOptionsSpace(spaceId);
      setRunOptionsOpen(true);
    }),
    discuss: { offered: messageSpaceIds.length > 0, onSelect: discuss },
    addSchedule: schedule.deed,
    activate: placement.activate,
    deactivate: placement.deactivate,
    clearRuns,
    clearMemories,
  } satisfies Record<string, SpaceDeed>;
  const entries: PackageMenuEntry[] = [
    ...packageEntries,
    {
      id: "run-options",
      group: "execution",
      icon: SlidersHorizontal,
      label: t("run.options.menuItem"),
      reason: runBlockedReason,
      ...deedEntry(deeds.runWithOptions),
    },
    {
      id: "discuss",
      group: "execution",
      icon: MessageSquare,
      label: t("run.discussInChat"),
      ...deedEntry(deeds.discuss),
    },
    {
      id: "schedule",
      group: "execution",
      icon: CalendarPlus,
      label: t("schedule.titleNew"),
      ...deedEntry(deeds.addSchedule),
    },
    ...placementEntries(placement, t),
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
      {runOptionsSpace && (
        <ReadSpaceProvider spaceId={runOptionsSpace}>
          <RunWithOptionsModal
            open={runOptionsOpen && canRunWithOptions}
            onClose={() => setRunOptionsOpen(false)}
            agent={detail}
            spaceId={runOptionsSpace}
            isPending={launcher.isPending}
            onSubmit={(submit) => launcher.launch(launchFromOptions(submit), runOptionsSpace)}
          />
        </ReadSpaceProvider>
      )}
      {runSpace.step}
      {messageSpace.node}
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
            ? asksSpace
              ? t(confirmText.asking)
              : t(confirmText.description, { name: detail.display_name, space: confirmSpace })
            : ""
        }
        confirmLabel={t("btn.delete", { ns: "common" })}
        confirmDisabled={asksSpace && !confirming.spaceId}
        isPending={deleteRuns.isPending || deleteAllMemories.isPending}
      >
        {asksSpace && (
          <SpaceField
            spaces={confirming.spaces}
            value={confirming.spaceId}
            onChange={(spaceId) => setConfirming({ ...confirming, spaceId })}
          />
        )}
      </ConfirmModal>
    </>
  );

  return { sections, deeds, dialogs };
}
