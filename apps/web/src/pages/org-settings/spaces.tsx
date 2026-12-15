// SPDX-License-Identifier: Apache-2.0

import { requestScopeChange } from "../../hooks/use-unsaved-changes";

/**
 * The organization's spaces as one table. Personal and ORPHANED personal spaces
 * (owner left, 30-day window, convert or sweep: RBAC spec §3.6) are ordinary
 * rows whose acts join the row's Actions menu; both are irreversible, hence confirmed,
 * the conversion by the dialog that names the team space it becomes.
 */

import { useState } from "react";
import { useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { AppWindow, Plus } from "lucide-react";
import { useSpaces, useSweepPersonalSpace } from "../../hooks/use-spaces";
import { usePermissions } from "../../hooks/use-permissions";
import { useStudioPath } from "../../hooks/use-scope";
import { isSpaceEnterable } from "../../lib/space-lists";
import { spaceLabel } from "../../lib/space-label";
import { EmptyState, EmptyStateAction } from "../../components/page-states";
import { DataTable } from "../../components/data-table";
import { ConfirmModal } from "../../components/confirm-modal";
import { SettingsPageActions } from "../../components/settings/settings-page-actions";
import type { MenuAction } from "../../lib/menu-action";
import { useSpaceColumns } from "./space-columns";
import { NEW_SPACE_PARAM, SpaceCreateModal } from "../../components/space-create-modal";
import { SpaceConvertModal } from "./space-convert-modal";
import { useUrlModal } from "../../hooks/use-url-modal";
import { isSpaceId } from "@appstrate/core/dashboard-addresses";

export function OrgSettingsSpacesPage() {
  const { t } = useTranslation(["settings", "common"]);
  const { data: spaces, isLoading, error } = useSpaces();
  const newSpace = useUrlModal(NEW_SPACE_PARAM);
  const [converting, setConverting] = useState<string | null>(null);
  const [sweeping, setSweeping] = useState<string | null>(null);
  const navigate = useNavigate();
  const studioPath = useStudioPath();
  const { can } = usePermissions();
  const sweep = useSweepPersonalSpace();

  // The space's settings index: the first entry its sidebar group lists for the caller (a
  // personal space has no General page).
  const handleSpaceClick = (spaceId: string) => {
    if (!isSpaceId(spaceId)) return;
    requestScopeChange(() => navigate(studioPath("settings", spaceId)));
  };

  const runSweep = () => {
    if (!sweeping) return;
    sweep.mutate(
      { params: { path: { id: sweeping } } },
      {
        onSuccess: (result) => {
          setSweeping(null);
          toast.success(
            t("spaces.personal.swept", {
              rehomed: result.rehomed_packages,
              deleted: result.deleted_packages,
            }),
          );
        },
      },
    );
  };

  const columns = useSpaceColumns({
    defaultLabel: t("models.default"),
    // Only an orphaned space offers them, each to the permission its route checks.
    onConvert: can("spaces:write") ? setConverting : undefined,
    onSweep: can("spaces:delete") ? setSweeping : undefined,
    actionsBusy: sweep.isPending,
  });

  // Reading is the route's gate (`spaces:read`); creating is its own permission.
  const create: MenuAction = {
    id: "create",
    icon: Plus,
    testId: "create-space-button",
    label: t("spaces.create"),
    onSelect: () => newSpace.open(),
    hidden: !can("spaces:write"),
  };

  return (
    <>
      <SettingsPageActions primary={create} />

      <DataTable
        tableId="spaces"
        label={t("common:switcher.workspacesColumn")}
        columns={columns}
        rows={spaces ?? []}
        rowKey={(space) => space.id}
        rowAction={(space) => handleSpaceClick(space.id)}
        rowActionable={(space) => !space.orphaned_at && isSpaceEnterable(space)}
        rowLabel={(space) => spaceLabel(space, t)}
        isLoading={isLoading}
        failure={error}
        empty={
          <EmptyState
            message={t("spaces.empty")}
            hint={t("spaces.emptyHint")}
            icon={AppWindow}
            compact
          >
            <EmptyStateAction action={create} />
          </EmptyState>
        }
      />

      {newSpace.value !== null && can("spaces:write") && (
        <SpaceCreateModal onClose={newSpace.close} />
      )}

      {converting !== null && can("spaces:write") && (
        <SpaceConvertModal spaceId={converting} onClose={() => setConverting(null)} />
      )}

      <ConfirmModal
        open={sweeping !== null}
        onClose={() => setSweeping(null)}
        title={t("spaces.personal.sweepTitle")}
        confirmLabel={t("spaces.personal.sweep")}
        description={t("spaces.personal.sweepConfirm")}
        isPending={sweep.isPending}
        onConfirm={runSweep}
      />
    </>
  );
}
