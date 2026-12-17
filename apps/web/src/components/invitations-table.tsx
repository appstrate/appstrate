// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's invitations, as a settings table: the pending ones, and
 * the declined ones until they would have expired.
 *
 * The organization's Users page and a space's Members page show the SAME
 * object — one org invitation that may carry space roles — so they share this
 * table rather than each drawing its own. A space page lists only the
 * invitations that assign that space. Tokens are organization invitation
 * authority, so the table shows to `members:invite` holders only, wherever it
 * is mounted.
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import type { AssignableOrgRole } from "@appstrate/shared-types";
import type { components } from "../api/client";
import { useCancelInvitation, useInviteMember, useOrg } from "../hooks/use-org";
import { usePermissions } from "../hooks/use-permissions";
import { useSpaceLabelOf, useSpaces } from "../hooks/use-spaces";
import { invitationUrl } from "../lib/invitation-url";
import { spaceRoleValue, useSpaceRoleOptions } from "../hooks/use-roles";
import { useCopyToClipboard } from "@appstrate/ui/use-copy-to-clipboard";
import { useUrlModalTarget } from "../hooks/use-url-modal";
import { ConfirmModal } from "./confirm-modal";
import { DataTable } from "./data-table";
import { Modal } from "./modal";
import { OrgInvitationForm } from "./org-invitation-form";
import { SettingsGroup } from "./settings/setting-row";
import { useInvitationColumns } from "./invitation-columns";

type Invitation = components["schemas"]["OrgInvitationInfo"];

export function InvitationsTable({
  orgId,
  invitations,
  spaceId,
}: {
  orgId: string;
  /** `undefined` while the list loads: the URL target is only judged on a loaded list. */
  invitations: Invitation[] | undefined;
  spaceId?: string;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const { currentOrg } = useOrg();
  const { can } = usePermissions();
  const { isLoading: spacesLoading } = useSpaces();
  const spaceLabelOf = useSpaceLabelOf();
  const { options: roles, isLoading: rolesLoading } = useSpaceRoleOptions();
  const { copy } = useCopyToClipboard();
  const [cancelingId, setCancelingId] = useState<string | null>(null);

  const canInvite = currentOrg?.id === orgId && can("members:invite");
  const canEdit = currentOrg?.id === orgId && can("members:change-role");
  const visible = (invitations ?? []).filter(
    (invitation) =>
      !spaceId || invitation.space_assignments.some((assignment) => assignment.spaceId === spaceId),
  );
  const editable = visible.filter((invitation) => invitation.status === "pending");
  const editParam = useUrlModalTarget("invitation", canEdit && invitations ? editable : undefined);
  const editing = editParam.target;
  const canceling = visible.find((invitation) => invitation.id === cancelingId);
  const spaceName = (id: string) => spaceLabelOf(id) ?? t("orgSettings.assignmentUnavailableSpace");

  const cancel = useCancelInvitation();
  const invite = useInviteMember();

  // A declined address is invited again as it was: same role, same spaces. The new invitation
  // answers the declined one, which leaves the list.
  const reinvite = (invitation: Invitation) =>
    invite.mutate(
      {
        params: { path: { orgId } },
        body: {
          email: invitation.email,
          // An invitation is only ever created or edited with an assignable role.
          role: invitation.role as AssignableOrgRole,
          space_assignments: invitation.space_assignments,
        },
      },
      { onSuccess: () => toast.success(t("orgSettings.reinvited", { email: invitation.email })) },
    );

  // Resolved on click: the origin is a browser fact, and nothing on screen
  // shows the clipboard changed, hence the toast. A refused copy toasts its own
  // error instead.
  const copyLink = async (invitation: Invitation) => {
    if (await copy(invitationUrl(invitation.token))) {
      toast.success(t("orgSettings.invitationLinkCopied"));
    }
  };

  const columns = useInvitationColumns({
    assignmentsLoading: spacesLoading || rolesLoading,
    assignments: (invitation) =>
      invitation.space_assignments.map((assignment) => ({
        spaceId: assignment.spaceId,
        space: spaceName(assignment.spaceId),
        role:
          roles.find((role) => role.value === spaceRoleValue(assignment))?.label ??
          t("orgSettings.assignmentUnavailableRole"),
      })),
    canEdit,
    isPending: cancel.isPending || invite.isPending,
    onEdit: (invitation) => editParam.open(invitation.id),
    onCopyLink: (invitation) => void copyLink(invitation),
    onCancel: (invitation) => setCancelingId(invitation.id),
    onReinvite: reinvite,
  });

  if (!canInvite || visible.length === 0) return null;

  return (
    <SettingsGroup title={t("orgSettings.invitations")} className="mt-8">
      <DataTable
        tableId="invitations"
        label={t("orgSettings.invitations")}
        columns={columns}
        rows={visible}
        rowKey={(invitation) => invitation.id}
        rowAction={canEdit ? (invitation) => editParam.open(invitation.id) : undefined}
        rowActionable={(invitation) => invitation.status === "pending"}
        rowLabel={(invitation) => t("orgSettings.editInvitationOf", { email: invitation.email })}
        isLoading={false}
      />
      {editing && (
        <Modal
          onClose={editParam.close}
          title={t("orgSettings.editInvitation")}
          className="max-h-[85dvh] overflow-y-auto sm:max-w-xl"
        >
          <OrgInvitationForm
            key={`${orgId}:${editing.id}`}
            orgId={orgId}
            invitation={editing}
            onSuccess={editParam.close}
            onCancel={editParam.close}
          />
        </Modal>
      )}
      <ConfirmModal
        open={!!canceling}
        onClose={() => {
          if (!cancel.isPending) setCancelingId(null);
        }}
        title={t("orgSettings.cancelInvitation")}
        confirmLabel={t("orgSettings.cancelInvitation")}
        isPending={cancel.isPending}
        description={
          canceling
            ? t(
                canceling.space_assignments.length
                  ? "orgSettings.cancelInvitationSpacesConfirm"
                  : "orgSettings.cancelInvitationConfirm",
                {
                  email: canceling.email,
                  spaces: canceling.space_assignments
                    .map((assignment) => spaceName(assignment.spaceId))
                    .join(", "),
                },
              )
            : ""
        }
        onConfirm={() => {
          if (!canceling) return;
          cancel.mutate(
            { params: { path: { orgId, invitationId: canceling.id } } },
            {
              onSuccess: () => setCancelingId(null),
            },
          );
        }}
      />
    </SettingsGroup>
  );
}
