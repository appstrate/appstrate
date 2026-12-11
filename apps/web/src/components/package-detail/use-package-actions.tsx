// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import {
  Download,
  Package,
  GitBranchPlus,
  GitFork,
  CalendarPlus,
  Trash2,
  PackagePlus,
  SlidersHorizontal,
  Library,
} from "lucide-react";
import type { PackageType } from "@appstrate/core/validation";
import type { AgentDetail, OrgPackageItemDetail } from "@appstrate/shared-types";
import { packagePermission } from "@appstrate/core/permissions";
import { useDeletePackage } from "../../hooks/use-packages";
import { useAgentRunsInFlightAcross } from "../../hooks/use-paginated-runs";
import { useOverviewMode } from "../../hooks/use-overview-mode";
import { useSpaceAction, useSpacesFor } from "../../hooks/use-space-action";
import { agentCreationWithIntegrationPath } from "../../lib/creation-handoff";
import { PACKAGE_TYPE_ICON } from "../../lib/package-type-icon";
import { ConfirmModal } from "../confirm-modal";
import { isOwnedSource } from "./owned-source";
import { usePackageFork } from "./use-package-fork";
import { usePackageActivationFlow } from "../package-audience/use-package-activation-flow";
import { useCatalogueEntry } from "./catalogue-link";
import { menuSections, type PackageMenuEntry } from "./package-menu";
import { deedEntry, deedOfAction, type SpaceDeed } from "../space-deed";
import { useStudioPath } from "../../hooks/use-scope";
import { packageListRest } from "../../lib/addresses";

/**
 * What the menu reads off the detail response: the home verdicts gating each act, and the facts
 * confirmations name. `agents` exists on the non-agent shape only.
 */
type PackageActionsDetail = Pick<
  AgentDetail,
  "source" | "display_name" | "home_writable" | "home_deletable" | "read_space_ids" | "space_ids"
> &
  Partial<Pick<AgentDetail, "running_runs" | "version_count">> &
  Partial<Pick<OrgPackageItemDetail, "name" | "agents">>;

/**
 * What an agent's menu adds to a package's: its deeds, each acting in a space, which the agent page
 * confirms or opens itself.
 */
interface AgentMenu {
  /** Open the advanced run launcher (per-run overrides). */
  runWithOptions: SpaceDeed;
  /**
   * Why this caller cannot launch at all (never published, working copy not theirs, unsaved edits),
   * translated.
   */
  runBlockedReason?: string;
  addSchedule: SpaceDeed;
  /** Export the full transitive bundle (.afps-bundle). */
  bundle: SpaceDeed;
  clearRuns: SpaceDeed;
  clearMemories: SpaceDeed;
}

export interface PackageActionsDropdownProps {
  packageId: string;
  type: PackageType;
  /** `undefined` while the detail is loading, which every gate reads as "no". */
  detail: PackageActionsDetail | undefined;
  isHistoricalVersion: boolean;
  downloadVersion?: string;
  /** Downloads `version`, read in `spaceId` when given (a space where the package is readable). */
  onDownload?: (version: string, spaceId?: string) => void;
  /**
   * ACTIVE in the working space (`undefined`: unknown): « Utiliser dans un agent » needs it with a
   * space selected.
   */
  isActiveHere?: boolean;
  onCreateVersion?: () => void;
  /** Why « Créer une version » is held back, already translated; `undefined` when it is not. */
  createVersionBlockedReason?: string;
  /**
   * The published version the catalogue sheet opens on; absent, the package as the reader sees it.
   */
  catalogueVersion?: string;
  agent?: AgentMenu;
}

/**
 * The menu's sections and the dialogs its entries open: what the package does, never where it goes.
 * Access, activation across spaces, the owner space and « Retirer » are the catalogue's, which
 * « Voir dans le catalogue » opens on this package. With a working space every deed acts there; in
 * « Tous les espaces » a deed naming no space acts in the page's space (`SpaceDeed`).
 */
export function usePackageActions({
  packageId,
  type,
  detail,
  isHistoricalVersion,
  downloadVersion,
  onDownload,
  isActiveHere,
  onCreateVersion,
  createVersionBlockedReason,
  catalogueVersion,
  agent,
}: PackageActionsDropdownProps) {
  const { t } = useTranslation(["agents", "common", "settings"]);
  const { on: overview } = useOverviewMode();
  const deletePkg = useDeletePackage(type);
  const navigate = useNavigate();
  const studio = useStudioPath();
  const catalogue = useCatalogueEntry(type, packageId, catalogueVersion);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const isOwned = isOwnedSource(detail?.source);
  const displayName = detail?.display_name || detail?.name || packageId;

  // The server's own verdict, not a re-derivation of it.
  const canWrite = detail?.home_writable === true;
  const isMutable = canWrite && !isHistoricalVersion && isOwned;
  // `delete` is an independent permission, and a custom role may grant `write` without it.
  const showDelete = isOwned && detail?.home_deletable === true;
  const spaceIds = detail?.space_ids;
  const published = (detail?.version_count ?? 0) > 0;
  const fork = usePackageFork(packageId, type);
  // The export needs `<type>:read`, which a summary-only caller (an `agents:run` runner) lacks,
  // in a readable placement. The file is the same from each of them.
  const readers = useSpacesFor(
    { permission: packagePermission(type, "read") },
    detail?.read_space_ids,
  );
  const exportFrom = readers.anyOf;
  const canExport = readers.offered && !!downloadVersion && !!onDownload;
  // A run resolves an integration's published version in a space where it is active: the agent
  // using it is created in one of those that grants writing agents.
  const useInAgent = useSpaceAction({ permission: "agents:write" }, spaceIds);
  // An agent with runs in flight is not deleted: in « Tous les espaces », in any space.
  const inFlight = useAgentRunsInFlightAcross(packageId, {
    enabled: overview && type === "agent",
  });
  const deleteHeld =
    type === "agent" &&
    (overview ? !inFlight.isError && inFlight.total !== 0 : (detail?.running_runs ?? 0) > 0);

  // Switching it on where the reader stands, the way out of a page saying it is off here. Anywhere
  // else, and in « Tous les espaces », is the catalogue's « Gérer l'accès… ».
  const activation = usePackageActivationFlow(packageId, { enabled: !overview });
  const activate: SpaceDeed = {
    offered: !overview && activation.mayActivate,
    onSelect: () => activation.activate(),
    disabled: activation.pending,
  };

  const useInAgentEntry = deedEntry(
    deedOfAction(useInAgent, () =>
      navigate(agentCreationWithIntegrationPath(studio(packageListRest("agent")), packageId)),
    ),
  );
  const forkEntry = deedEntry(fork.deed);

  const entries: PackageMenuEntry[] = [
    {
      id: "use-in-agent",
      group: "build",
      icon: PACKAGE_TYPE_ICON.agent,
      label: t("integrationWizard.ready.useInAgent"),
      ...useInAgentEntry,
      // With a space selected, only where it is active.
      hidden:
        useInAgentEntry.hidden ||
        type !== "integration" ||
        !published ||
        (!overview && isActiveHere !== true),
    },
    {
      id: "catalogue",
      group: "build",
      icon: Library,
      label: catalogue?.label ?? "",
      hidden: !catalogue,
      onSelect: () => catalogue && navigate(catalogue.to, { state: catalogue.state }),
    },
    {
      id: "download",
      group: agent ? "export" : "build",
      icon: Download,
      label: t("btn.download", { ns: "common" }),
      hidden: !canExport,
      onSelect: () => onDownload?.(downloadVersion!, exportFrom),
    },
    {
      id: "create-version",
      group: "build",
      icon: GitBranchPlus,
      label: t("version.createVersion"),
      reason: createVersionBlockedReason,
      hidden: !isMutable || !onCreateVersion,
      onSelect: onCreateVersion,
    },
    {
      id: "fork",
      group: "build",
      icon: GitFork,
      label: t("fork.button"),
      ...forkEntry,
      hidden: forkEntry.hidden || isOwned,
    },
    {
      id: "run-options",
      group: "execution",
      icon: SlidersHorizontal,
      label: t("run.options.menuItem"),
      reason: agent?.runBlockedReason,
      ...deedEntry(agent?.runWithOptions),
    },
    {
      id: "schedule",
      group: "execution",
      icon: CalendarPlus,
      label: t("schedule.titleNew"),
      ...deedEntry(agent?.addSchedule),
    },
    {
      id: "bundle",
      group: "export",
      icon: Package,
      label: t("bundle.download"),
      reason: published ? undefined : t("bundle.requiresVersion"),
      ...deedEntry(agent?.bundle),
    },
    {
      id: "clear-runs",
      group: "administration",
      icon: Trash2,
      label: t("detail.clearRuns"),
      destructive: true,
      ...deedEntry(agent?.clearRuns),
    },
    {
      id: "clear-memories",
      group: "administration",
      icon: Trash2,
      label: t("detail.clearMemories"),
      destructive: true,
      ...deedEntry(agent?.clearMemories),
    },
    {
      id: "delete",
      group: "administration",
      icon: Trash2,
      label: t("btn.delete"),
      destructive: true,
      disabled: deleteHeld,
      // A dependency that an agent still uses cannot be deleted.
      hidden: !showDelete || (!agent && detail?.agents?.length !== 0),
      onSelect: () => setConfirmOpen(true),
    },
  ];
  // A skill's or a tool's one header deed is switching it on here: an agent's is « Lancer », an
  // integration's its own header button.
  const primary: PackageMenuEntry | undefined =
    !agent && type !== "integration"
      ? {
          id: "activate",
          group: "administration",
          icon: PackagePlus,
          label: t("detail.activate"),
          ...deedEntry(activate),
        }
      : undefined;
  const sections = menuSections(entries);

  const dialogs = (
    <>
      {!isOwned && fork.modal}
      {activation.dialog}

      <ConfirmModal
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        title={t(agent ? "detail.deleteTitle" : "detail.deletePackageTitle")}
        description={
          agent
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
    </>
  );

  return { primary, sections, dialogs };
}
