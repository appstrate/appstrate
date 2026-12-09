// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import {
  ArrowRightLeft,
  Download,
  Package,
  GitBranchPlus,
  GitFork,
  CalendarPlus,
  Trash2,
  PackageMinus,
  PackageX,
  PackagePlus,
  SlidersHorizontal,
  Share2,
  Library,
  ToggleRight,
} from "lucide-react";
import type { PackageType } from "@appstrate/core/validation";
import type { AgentDetail, OrgPackageItemDetail } from "@appstrate/shared-types";
import { packagePermission } from "@appstrate/core/permissions";
import { useDeletePackage } from "../../hooks/use-packages";
import { useAgentRunsInFlightAcross } from "../../hooks/use-paginated-runs";
import { useCurrentSpaceId } from "../../hooks/use-current-space";
import { useOverviewMode } from "../../hooks/use-overview-mode";
import { useSpaceAction, useSpacesFor } from "../../hooks/use-space-action";
import { useSpaceLabelOf, useSpaces } from "../../hooks/use-spaces";
import { useUrlModalTarget } from "../../hooks/use-url-modal";
import { useRowSpaceGrants } from "../../hooks/use-permissions";
import { homeOpensAudience, mayOpenAudience } from "../../lib/catalogue-gates";
import { mayManageActivation } from "../../lib/activation-spaces";
import { useAudienceSpaceIds } from "../../hooks/use-reach-space-targets";
import { catalogueHref } from "../../lib/catalogue-link";
import { agentCreationWithIntegrationPath } from "../../lib/creation-handoff";
import { PACKAGE_TYPE_ICON } from "../../lib/package-type-icon";
import { ConfirmModal } from "../confirm-modal";
import { RemoveFromSpaceConfirm } from "../remove-from-space-confirm";
import { isOwnedSource } from "./owned-source";
import { MoveHomeSpaceDialog } from "./move-home-space-dialog";
import { usePackageFork } from "./use-package-fork";
import { PackageAudienceDialog, ACCESS_PARAM } from "../package-audience/audience-dialog";
import { PackageActivationDialog } from "../package-activation/activation-dialog";
import { usePackageActivationFlow } from "../package-audience/use-package-activation-flow";
import { useCatalogueEntry } from "./catalogue-link";
import { menuSections, type PackageMenuEntry } from "./package-menu";
import { usePackageAcrossSpaces, usePackagePlacement } from "../../hooks/use-library";
import {
  deedEntry,
  activateInSpaces,
  deedOfAction,
  usePageSpaceDeed,
  type SpaceDeed,
} from "../space-deed";

/**
 * What the menu reads off the detail response: the home verdicts gating each act, and the facts
 * confirmations name. `agents` exists on the non-agent shape only.
 */
type PackageActionsDetail = Pick<
  AgentDetail,
  | "source"
  | "display_name"
  | "home_space_id"
  | "home_writable"
  | "home_deletable"
  | "home_shareable"
  | "read_space_ids"
  | "space_ids"
  | "availability"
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
 * The menu's sections and the dialogs its entries open. With a working space every deed acts
 * there; in « Tous les espaces » a deed naming no space acts in the page's space (`SpaceDeed`):
 * switching the package off acts there without entering it, « Activer dans… » alone names its
 * spaces, « Gérer l'accès… » decides where it is offered, and « Changer de propriétaire… » moves
 * its home in either view.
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
  // The space each act targets, kept while its dialog fades out.
  const [removing, setRemoving] = useState<string | null>(null);
  const [deactivating, setDeactivating] = useState<string | null>(null);
  const [movingHome, setMovingHome] = useState(false);
  const [activationOpen, setActivationOpen] = useState(false);
  // Each opening of the move dialog mounts a fresh one; it stays mounted while it fades out.
  const [moveOpenings, setMoveOpenings] = useState(0);
  const spaceId = useCurrentSpaceId();
  const spaceLabelOf = useSpaceLabelOf();
  const navigate = useNavigate();
  const catalogue = useCatalogueEntry(type, packageId, catalogueVersion);
  // Keep the target while closing so the confirmation retains its wording during the fade.
  const [confirmOpen, setConfirmOpen] = useState(false);
  const askConfirm = (deactivateIn: string | null) => {
    setDeactivating(deactivateIn);
    setConfirmOpen(true);
  };

  const isOwned = isOwnedSource(detail?.source);
  const displayName = detail?.display_name || detail?.name || packageId;

  // The server's own verdict, not a re-derivation of it.
  const canWrite = detail?.home_writable === true;
  const isMutable = canWrite && !isHistoricalVersion && isOwned;
  // An integration's move also asks `integrations:configure` in its home, unknown when it is not seen.
  const grants = useRowSpaceGrants();
  const homeSpaceId = detail?.home_space_id;
  const movable =
    canWrite &&
    isOwned &&
    (type !== "integration" || (!!homeSpaceId && grants(homeSpaceId, "integrations:configure")));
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

  // The placement deeds act in the working space; in « Tous les espaces », in the space picked.
  const placement = usePackagePlacement(packageId, { enabled: !overview });
  // « Gérer l'accès… »: `mayOpenAudience` on the organization library row, as the availability
  // card's « Modifier », or the facts of the detail that open it alone (`homeOpensAudience`).
  // « Gérer l'activation… » reads the same row: the spaces holding the package. Both are the
  // package's, not the version's or the source's: neither `isHistoricalVersion` nor `isOwned`
  // gates them.
  const homeOpens =
    !!detail &&
    (detail.home_shareable ||
      homeOpensAudience({ allowed_actions: detail.availability?.allowed_actions ?? [] }));
  const audienceSpaces = useAudienceSpaceIds();
  const across = usePackageAcrossSpaces(packageId, { enabled: !!detail });
  const { data: listedSpaces } = useSpaces();
  const activationManageable = !!across.row && mayManageActivation(across.row, listedSpaces ?? []);
  const audienceOpen = homeOpens || (!!across.row && mayOpenAudience(across.row, audienceSpaces));
  // A catalogue overlaid on this page reads the same parameter for its own package.
  const access = useUrlModalTarget(
    ACCESS_PARAM,
    !detail || across.loading ? undefined : audienceOpen ? [{ id: packageId }] : [],
    { ownsValue: (value) => value === packageId },
  );
  const activation = usePackageActivationFlow(packageId, { enabled: !overview });
  const activate: SpaceDeed = overview
    ? {
        ...activateInSpaces(t, across.activatableIn, (target) => placement.setActive(target, true)),
        disabled: placement.pending,
      }
    : {
        offered: activation.mayActivate,
        onSelect: () => activation.activate(),
        disabled: activation.pending,
      };
  const deactivateInPage = usePageSpaceDeed(across.deactivatableIn, askConfirm);
  const deactivate: SpaceDeed = overview
    ? { ...deactivateInPage, disabled: deactivateInPage.disabled || placement.pending }
    : {
        offered: placement.deactivatable,
        onSelect: () => askConfirm(spaceId),
        disabled: placement.pending,
      };
  const remove: SpaceDeed = {
    offered: placement.removable,
    onSelect: () => setRemoving(spaceId),
    disabled: placement.pending,
  };

  const useInAgentEntry = deedEntry(
    deedOfAction(useInAgent, () => navigate(agentCreationWithIntegrationPath(packageId))),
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
      id: "activate",
      group: "administration",
      icon: PackagePlus,
      label: t("detail.activate"),
      // An integration's is its header button (`IntegrationActivateButton`).
      ...deedEntry(type === "integration" ? undefined : activate),
    },
    {
      id: "deactivate",
      group: "administration",
      icon: PackageMinus,
      label: t("detail.deactivate"),
      ...deedEntry(deactivate),
    },
    {
      id: "remove-here",
      group: "administration",
      icon: PackageX,
      label: t("btn.remove", { ns: "common" }),
      destructive: true,
      ...deedEntry(remove),
    },
    {
      id: "access",
      group: "administration",
      icon: Share2,
      label: t("packages.access", { ns: "settings" }),
      hidden: !audienceOpen,
      onSelect: () => access.open(packageId),
    },
    {
      id: "activation",
      group: "administration",
      icon: ToggleRight,
      label: t("activation.manage", { ns: "settings" }),
      hidden: !activationManageable,
      onSelect: () => setActivationOpen(true),
    },
    {
      id: "move-home",
      group: "administration",
      icon: ArrowRightLeft,
      label: t("packages.changeOwner", { ns: "settings" }),
      // The move (`PUT …/home`) is the package's, whichever version is viewed.
      hidden: !movable,
      onSelect: () => {
        setMoveOpenings((count) => count + 1);
        setMovingHome(true);
      },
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
      onSelect: () => askConfirm(null),
    },
  ];
  // A skill's or a tool's one header deed is switching it on here: an agent's is « Lancer », an
  // integration's its own header button.
  const primary =
    !agent && type !== "integration" ? entries.find((entry) => entry.id === "activate") : undefined;
  const sections = menuSections(entries.filter((entry) => entry !== primary));
  const deactivatingLabel = deactivating ? (spaceLabelOf(deactivating) ?? deactivating) : "";

  const dialogs = (
    <>
      {access.target && (
        <PackageAudienceDialog item={{ id: packageId, name: displayName }} onClose={access.close} />
      )}
      {activationOpen && (
        <PackageActivationDialog
          item={{ id: packageId, name: displayName }}
          onClose={() => setActivationOpen(false)}
        />
      )}
      {moveOpenings > 0 && detail && (
        <MoveHomeSpaceDialog
          key={moveOpenings}
          open={movingHome}
          packageId={packageId}
          type={type}
          homeSpaceId={detail.home_space_id}
          onClose={() => setMovingHome(false)}
        />
      )}
      {!isOwned && fork.modal}
      {activation.dialog}

      <RemoveFromSpaceConfirm
        removal={
          removing
            ? {
                packageId,
                name: displayName,
                target: removing,
                targetLabel: spaceLabelOf(removing) ?? removing,
              }
            : null
        }
        onClose={() => setRemoving(null)}
        onRemoved={removing ? () => navigate(catalogueHref(type)) : undefined}
      />

      <ConfirmModal
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        title={
          deactivating
            ? t("detail.deactivateTitle", { space: deactivatingLabel })
            : t(agent ? "detail.deleteTitle" : "detail.deletePackageTitle")
        }
        description={
          deactivating
            ? t("packages.deactivateConfirm", {
                name: displayName,
                space: deactivatingLabel,
                ns: "settings",
              })
            : agent
              ? t("detail.deleteConfirm", { name: displayName })
              : t("packages.deleteConfirm", {
                  type: t(`packages.type.${type}`, { ns: "settings" }),
                  name: displayName,
                  ns: "settings",
                })
        }
        confirmLabel={deactivating ? t("detail.deactivate") : t("btn.delete", { ns: "common" })}
        isPending={placement.pending || deletePkg.isPending}
        onConfirm={() => {
          const onSuccess = () => setConfirmOpen(false);
          if (deactivating) placement.setActive(deactivating, false, { onSuccess });
          else deletePkg.mutate(packageId, { onSuccess });
        }}
      />
    </>
  );

  return { primary, sections, dialogs };
}
