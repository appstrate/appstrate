// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import { Download, Package, GitBranchPlus, GitFork, Trash2 } from "lucide-react";
import type { PackageType } from "@appstrate/core/validation";
import type { AgentDetail, OrgPackageItemDetail } from "@appstrate/shared-types";
import { packagePermission } from "@appstrate/core/permissions";
import { useDeletePackage } from "../../hooks/use-packages";
import { useAgentRunsInFlightAcross } from "../../hooks/use-paginated-runs";
import { useSpaceAction, useSpacesFor } from "../../hooks/use-space-action";
import { agentCreationWithIntegrationPath } from "../../lib/creation-handoff";
import { PACKAGE_TYPE_ICON } from "../../lib/package-type-icon";
import { ConfirmModal } from "../confirm-modal";
import { DeleteAssistantModal } from "../delete-assistant-modal";
import { isOwnedSource } from "./owned-source";
import { usePackageFork } from "./use-package-fork";
import { menuSections, type PackageMenuEntry } from "./package-menu";
import { deedEntry, deedOfAction } from "../space-deed";
import { useStudioPath } from "../../hooks/use-scope";
import { isSpaceId, packageListRest } from "../../lib/addresses";

/**
 * What the menu reads off the detail response: the home verdicts gating each act, and the facts
 * confirmations name.
 */
type PackageActionsDetail = Pick<
  AgentDetail,
  | "source"
  | "display_name"
  | "home_space_id"
  | "home_writable"
  | "home_deletable"
  | "read_space_ids"
  | "space_ids"
> &
  Partial<Pick<AgentDetail, "version_count">> &
  Partial<Pick<OrgPackageItemDetail, "name" | "dependents">>;

export interface PackageActionsProps {
  packageId: string;
  type: PackageType;
  /** The reader's own (`is_assistant`): it has no version, so what asks for one is never offered. */
  assistant: boolean;
  /** `undefined` while the detail is loading, which every gate reads as "no". */
  detail: PackageActionsDetail | undefined;
  isHistoricalVersion: boolean;
  downloadVersion?: string;
  /** Downloads `version`, read in `spaceId` (a space where the package is readable). */
  onDownload?: (version: string, spaceId?: string) => void;
  /** An agent's export with its dependencies (.afps-bundle), from `spaceId`. */
  onDownloadBundle?: (version: string | undefined, spaceId?: string) => void;
  /** The version exported needs a message, which another platform may not ask for: said as it leaves. */
  messageRequired?: boolean;
  onCreateVersion?: () => void;
  /** Why « Créer une version » is held back, already translated; `undefined` when it is not. */
  createVersionBlockedReason?: string;
}

/**
 * The package sheet's Actions menu and the dialogs its entries open: what is decided about the
 * package itself, for every space. Nothing set in a space is here (spec §6.1): its activation, its
 * configuration and its runs are its Studio page's.
 */
export function usePackageActions({
  packageId,
  type,
  assistant: isAssistant,
  detail,
  isHistoricalVersion,
  downloadVersion,
  onDownload,
  onDownloadBundle,
  messageRequired,
  onCreateVersion,
  createVersionBlockedReason,
}: PackageActionsProps) {
  const { t } = useTranslation(["agents", "common", "settings"]);
  const deletePkg = useDeletePackage(type);
  const navigate = useNavigate();
  const studio = useStudioPath();
  const [confirmOpen, setConfirmOpen] = useState(false);

  const isOwned = isOwnedSource(detail?.source);
  const displayName = detail?.display_name || detail?.name || packageId;

  // The server's own verdict, not a re-derivation of it.
  const canWrite = detail?.home_writable === true;
  const isMutable = canWrite && !isHistoricalVersion && isOwned;
  // `delete` is an independent permission, and a custom role may grant `write` without it.
  const showDelete = isOwned && detail?.home_deletable === true;
  const published = (detail?.version_count ?? 0) > 0;
  const assistant =
    isAssistant && detail?.home_space_id
      ? { id: packageId, spaceId: detail.home_space_id }
      : undefined;
  const fork = usePackageFork(
    packageId,
    type,
    assistant && { name: displayName, spaceId: assistant.spaceId },
  );
  const forkable = !isOwned || isAssistant;
  // The export needs `<type>:read`, which a summary-only caller (an `agents:run` runner) lacks,
  // in a space where the package reads, an inactive placement included (`read_space_ids`): the
  // archive is the package's own files, the same from each of them.
  const readers = useSpacesFor(
    { permission: packagePermission(type, "read") },
    detail?.read_space_ids,
  );
  const exportFrom = readers.anyOf;
  const canExport = readers.offered && !!downloadVersion && !!onDownload;
  // The bundle is an execution door: its route requires the agent ACTIVE in the space it reads
  // (`requireActiveAgent`), so it is read among `space_ids`, not every readable placement.
  const bundleReaders = useSpacesFor({ permission: "agents:read" }, detail?.space_ids);
  // A run resolves an integration's published version in a space where it is active: the agent
  // using it is created in one of those that grants writing agents, its index opened there.
  const useInAgent = useSpaceAction({ permission: "agents:write" }, detail?.space_ids, {
    step: {
      title: t("useInAgentStep.title", { name: displayName }),
      confirm: t("useInAgentStep.confirm"),
      excludedReason: t("useInAgentStep.excluded"),
    },
  });
  // An agent with runs in flight in any space is not deleted; while their count is read the
  // deletion waits, saying nothing it does not know yet.
  const inFlight = useAgentRunsInFlightAcross(packageId, { enabled: type === "agent" });
  const runsHold = type === "agent" && !inFlight.isError && inFlight.total !== 0;
  const runsInFlight = runsHold && inFlight.total !== undefined;
  // The server refuses the deletion (409 `in_use`) while any package of the organization declares
  // it, whatever the reader sees: the detail's `dependents` lists exactly those.
  const dependents = detail?.dependents?.length ?? 0;

  const useInAgentEntry = deedEntry(
    deedOfAction(useInAgent, (spaceId) =>
      navigate(
        agentCreationWithIntegrationPath(
          studio(packageListRest("agent"), isSpaceId(spaceId) ? spaceId : undefined),
          packageId,
        ),
      ),
    ),
  );
  const forkEntry = deedEntry(fork.deed);
  const warnOfMessage = () => {
    if (messageRequired) toast.warning(t("version.messageRequired"));
  };

  const entries: PackageMenuEntry[] = [
    {
      id: "use-in-agent",
      group: "build",
      icon: PACKAGE_TYPE_ICON.agent,
      label: t("integrationWizard.ready.useInAgent"),
      ...useInAgentEntry,
      hidden: useInAgentEntry.hidden || type !== "integration" || !published,
    },
    {
      id: "create-version",
      group: "build",
      icon: GitBranchPlus,
      label: t("version.createVersion"),
      reason: createVersionBlockedReason,
      hidden: !isMutable || !onCreateVersion || isAssistant,
      onSelect: onCreateVersion,
    },
    {
      id: "fork",
      group: "build",
      icon: GitFork,
      label: t("fork.button"),
      ...forkEntry,
      hidden: forkEntry.hidden || !forkable,
    },
    {
      id: "download",
      group: "export",
      icon: Download,
      label: t("btn.download", { ns: "common" }),
      hidden: !canExport || isAssistant,
      onSelect: () => {
        onDownload?.(downloadVersion!, exportFrom);
        warnOfMessage();
      },
    },
    {
      id: "bundle",
      group: "export",
      icon: Package,
      label: t("bundle.download"),
      reason: published ? undefined : t("bundle.requiresVersion"),
      hidden: type !== "agent" || !onDownloadBundle || !bundleReaders.offered || isAssistant,
      onSelect: () => {
        onDownloadBundle?.(downloadVersion, bundleReaders.anyOf);
        warnOfMessage();
      },
    },
    {
      id: "delete",
      group: "administration",
      icon: Trash2,
      label: t("btn.delete"),
      destructive: true,
      disabled: runsHold || dependents > 0,
      reason:
        dependents > 0
          ? t("packages.deleteInUse", { ns: "settings", count: dependents })
          : runsInFlight
            ? t("apiError.agent_in_use", { ns: "common" })
            : undefined,
      hidden: !showDelete,
      onSelect: () => setConfirmOpen(true),
    },
  ];
  const sections = menuSections(entries);

  const dialogs = (
    <>
      {forkable && fork.modal}
      {useInAgent.step}
      {assistant ? (
        <DeleteAssistantModal
          assistant={assistant}
          open={confirmOpen}
          onClose={() => setConfirmOpen(false)}
        />
      ) : (
        <ConfirmModal
          open={confirmOpen}
          onClose={() => setConfirmOpen(false)}
          title={t(type === "agent" ? "detail.deleteTitle" : "detail.deletePackageTitle")}
          description={
            type === "agent"
              ? t("detail.deleteConfirm", { name: displayName })
              : t("packages.deleteConfirm", {
                  type: t(`packages.type.${type}`, { ns: "settings" }),
                  name: displayName,
                  ns: "settings",
                })
          }
          confirmLabel={t("btn.delete", { ns: "common" })}
          isPending={deletePkg.isPending}
          onConfirm={() => deletePkg.mutate(packageId, { onSuccess: () => setConfirmOpen(false) })}
        />
      )}
    </>
  );

  return { sections, dialogs };
}
