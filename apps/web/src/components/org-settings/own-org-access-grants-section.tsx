// SPDX-License-Identifier: Apache-2.0

/**
 * The MCP clients the reader authorized on this organization or one of its spaces. A CLI session
 * acts in every organization of its owner, so it cannot be told apart per organization: the
 * account's devices page lists those.
 */

import { useState } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { Plug } from "lucide-react";
import { $api } from "../../api/client";
import { accountPath } from "../../lib/addresses";
import {
  ACCESS_GRANT_PATHS,
  grantLabel,
  grantTargetPhrase,
  ownOrgMcpGrants,
  type AccessGrant,
} from "../../lib/access-grants";
import { invalidatePaths } from "../../lib/query-keys";
import { useMcpGrantColumns } from "../access-grant-columns";
import { ConfirmModal } from "../confirm-modal";
import { DataTable } from "../data-table";
import { EmptyState, ErrorState } from "../page-states";
import { SettingsGroup } from "../settings/setting-row";

export function OwnOrgAccessGrantsSection({ orgId }: { orgId: string }) {
  const { t } = useTranslation(["settings", "common"]);
  const queryClient = useQueryClient();

  const { data, isLoading, error } = $api.useQuery(
    "get",
    "/api/auth/access-grants",
    {},
    { select: (envelope) => ownOrgMcpGrants(envelope.data, orgId) },
  );
  const revoke = $api.useMutation("post", "/api/auth/access-grants/revoke", {
    onSuccess: () => void invalidatePaths(queryClient, [...ACCESS_GRANT_PATHS]),
  });
  const [pending, setPending] = useState<AccessGrant | null>(null);

  const columns = useMcpGrantColumns<AccessGrant>({
    showHolder: false,
    revokingId: revoke.isPending ? (revoke.variables?.body.id ?? null) : null,
    onRevoke: setPending,
  });

  return (
    <SettingsGroup
      title={t("appsPage.ownTitle")}
      description={
        <>
          {t("appsPage.ownDescription")}{" "}
          <Link to={accountPath("devices")} className="text-foreground underline">
            {t("appsPage.devicesLink")}
          </Link>
        </>
      }
    >
      {error ? (
        <ErrorState error={error} />
      ) : (
        <DataTable
          tableId="access-grants-me-org"
          columns={columns}
          rows={data ?? []}
          rowKey={(grant) => grant.id}
          label={t("appsPage.ownTitle")}
          isLoading={isLoading}
          empty={
            <EmptyState
              icon={Plug}
              message={t("accessGrants.mcpEmptyTitle")}
              hint={t("appsPage.ownEmptyHint")}
              compact
            />
          }
        />
      )}

      <ConfirmModal
        open={pending !== null}
        title={t("accessGrants.confirmRevokeTitle")}
        description={
          pending?.target
            ? t("accessGrants.confirmRevokeMcp", {
                name: grantLabel(pending, t),
                target: grantTargetPhrase(pending.target, t),
              })
            : ""
        }
        confirmLabel={t("devices.revoke")}
        variant="destructive"
        isPending={revoke.isPending}
        onConfirm={() => {
          if (!pending) return;
          revoke.mutate({ body: { id: pending.id } }, { onSuccess: () => setPending(null) });
        }}
        onClose={() => setPending(null)}
      />
    </SettingsGroup>
  );
}
