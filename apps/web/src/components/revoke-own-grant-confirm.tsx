// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { ConfirmModal } from "./confirm-modal";
import { grantLabel, grantTargetPhrase, type AccessGrant } from "../lib/access-grants";

/**
 * Asks before revoking one of the reader's own access grants: an MCP client named with where it
 * acts, a CLI session by its device. Open while `grant` is set.
 */
export function RevokeOwnGrantConfirm({
  grant,
  isPending,
  onConfirm,
  onClose,
}: {
  grant: AccessGrant | null;
  isPending: boolean;
  onConfirm: (grant: AccessGrant) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  return (
    <ConfirmModal
      open={grant !== null}
      title={t("accessGrants.confirmRevokeTitle")}
      description={
        !grant
          ? ""
          : grant.target
            ? t("accessGrants.confirmRevokeMcp", {
                name: grantLabel(grant, t),
                target: grantTargetPhrase(grant.target, t),
              })
            : t("accessGrants.confirmRevokeCli", { name: grantLabel(grant, t) })
      }
      confirmLabel={t("devices.revoke")}
      variant="destructive"
      isPending={isPending}
      onConfirm={() => grant && onConfirm(grant)}
      onClose={onClose}
    />
  );
}
