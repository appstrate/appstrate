// SPDX-License-Identifier: Apache-2.0

/**
 * The invitation column set.
 *
 * An invitation is a record like a member is — the same fields in the same
 * order on every row — so it takes the table rather than a stacked card
 * reprinting "Accès à l'organisation" and "Rôles dans les espaces" on each one.
 * Editing is what a click on a pending row does, and it is the menu's first
 * entry; copying the link and cancelling follow, cancelling last because it is
 * destructive. A declined invitation says so under its address and keeps its
 * expiry date, the day it leaves the list; its one action is to invite the
 * address again: its link joins nothing.
 */
import { useTranslation } from "react-i18next";
import { Link2, Pencil, RotateCw, Trash2 } from "lucide-react";
import type { components } from "../api/schema";
import type { DataColumn } from "./data-table";
import { rowActionsColumn } from "./row-actions-column";
import { TableRowActions } from "./table-row-actions";
import { CellDate, CellText } from "./table-cells";
import { InvitationSpaces, type SpaceAssignment } from "./invitation-spaces";
import { roleI18nKey } from "../hooks/use-permissions";
import { Badge } from "@appstrate/ui/components/badge";
import { Skeleton } from "@appstrate/ui/components/skeleton";

type Invitation = components["schemas"]["OrgInvitationInfo"];

export function useInvitationColumns({
  assignments,
  assignmentsLoading = false,
  canEdit,
  isPending,
  onEdit,
  onCopyLink,
  onCancel,
  onReinvite,
}: {
  /** Each space the invitation assigns, named, with the role it gives there. */
  assignments: (invitation: Invitation) => SpaceAssignment[];
  /** The spaces or roles that name the assignments are still being read. */
  assignmentsLoading?: boolean;
  canEdit: boolean;
  /** A cancel or a new invitation is in flight. */
  isPending: boolean;
  onEdit: (invitation: Invitation) => void;
  onCopyLink: (invitation: Invitation) => void;
  onCancel: (invitation: Invitation) => void;
  onReinvite: (invitation: Invitation) => void;
}): DataColumn<Invitation>[] {
  const { t } = useTranslation(["settings", "common"]);

  return [
    {
      id: "email",
      header: t("orgSettings.emailColumn"),
      width: 120,
      elastic: true,
      cell: (invitation) =>
        invitation.status === "declined" ? (
          // Under the address, which keeps the column's width. `items-start` sizes each child
          // to its content: capped at the column, or `truncate` would never engage.
          <div className="flex min-w-0 flex-col items-start gap-0.5 py-1 [&>*]:max-w-full">
            <CellText strong>{invitation.email}</CellText>
            <Badge variant="warning">{t("orgSettings.invitationDeclined")}</Badge>
          </div>
        ) : (
          <CellText strong>{invitation.email}</CellText>
        ),
    },
    {
      id: "role",
      header: t("orgSettings.roleColumn"),
      width: 100,
      elastic: true,
      cell: (invitation) => <CellText>{t(roleI18nKey(invitation.role))}</CellText>,
    },
    {
      id: "spaces",
      header: t("orgSettings.inviteSpacesLabel"),
      width: 80,
      elastic: true,
      cell: (invitation) =>
        assignmentsLoading ? (
          <Skeleton className="h-4 w-40" />
        ) : (
          <InvitationSpaces assignments={assignments(invitation)} />
        ),
    },
    {
      id: "expires",
      header: t("orgSettings.expiresColumn"),
      width: 92,
      align: "end",
      cell: (invitation) => <CellDate value={invitation.expiresAt} granularity="date" />,
    },
    rowActionsColumn((invitation) => {
      const declined = invitation.status === "declined";
      return (
        <TableRowActions
          menuLabel={t("orgSettings.moreInvitationActions", { email: invitation.email })}
          isPending={isPending}
          actions={[
            {
              id: "reinvite",
              label: t("orgSettings.reinvite"),
              icon: RotateCw,
              onSelect: () => onReinvite(invitation),
              hidden: !declined,
            },
            {
              id: "edit",
              label: t("orgSettings.editInvitation"),
              icon: Pencil,
              onSelect: () => onEdit(invitation),
              hidden: declined || !canEdit,
            },
            {
              id: "copy-link",
              label: t("common:btn.copyLink"),
              icon: Link2,
              onSelect: () => onCopyLink(invitation),
              hidden: declined,
            },
            {
              id: "cancel",
              label: t("orgSettings.cancelInvitation"),
              icon: Trash2,
              onSelect: () => onCancel(invitation),
              destructive: true,
              hidden: declined,
            },
          ]}
        />
      );
    }),
  ];
}
