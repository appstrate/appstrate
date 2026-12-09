// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Plus, Send } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { ConfirmModal } from "../confirm-modal";
import { DataTable } from "../data-table";
import { DisabledReasonTooltip } from "../disabled-reason-tooltip";
import { EmptyState, EmptyStateAction } from "../page-states";
import {
  CONNECTION_REQUESTS_LIMIT,
  useCancelConnectionRequest,
  useConnectionRequests,
  type ConnectionRequest,
} from "../../hooks/use-connection-requests";
import type { IntegrationDetailWire } from "../../hooks/use-integrations";
import { usePermissions } from "../../hooks/use-permissions";
import { useScopeSetsByAuth } from "../../hooks/use-scope-sets";
import { authMethodLabel } from "../../lib/integration-presentation";
import type { MenuAction } from "../../lib/menu-action";
import { errorMessage } from "../../lib/mutation-error";
import { TOOLBAR_ACTION } from "../../lib/toolbar-button";
import { scopeChoiceFor } from "./connect-scope-choice";
import { useConnectionRequestColumns } from "./connection-request-columns";
import { ConnectionRequestModal, type RequestAuthOption } from "./connection-request-modal";

/**
 * The working space's connection requests for one integration, for the readers of
 * `connection-requests:read`: who was asked to connect with which permission set, and where each
 * answer stands. A request names a set, so an auth without a choice of scopes has none.
 */
export function ConnectionRequestsSection({
  packageId,
  detail,
}: {
  packageId: string;
  detail: IntegrationDetailWire;
}) {
  const { can } = usePermissions();
  if (!can("connection-requests:read")) return null;
  return <ConnectionRequestsTable packageId={packageId} detail={detail} />;
}

function ConnectionRequestsTable({
  packageId,
  detail,
}: {
  packageId: string;
  detail: IntegrationDetailWire;
}) {
  const { t } = useTranslation("settings");
  const { can } = usePermissions();
  const canWrite = can("connection-requests:write");
  const list = useConnectionRequests(packageId);
  const cancel = useCancelConnectionRequest();
  const [requesting, setRequesting] = useState(false);
  const [cancelling, setCancelling] = useState<ConnectionRequest | null>(null);

  const choiceAuths = detail.auths.filter((auth) =>
    scopeChoiceFor(detail.manifest.auths?.[auth.auth_key]),
  );
  const sets = useScopeSetsByAuth(
    packageId,
    choiceAuths.map((auth) => auth.auth_key),
  );
  const labelOf = (auth: (typeof detail.auths)[number]) =>
    authMethodLabel(auth, detail.auths, t(`integration.auth.type.${auth.type}`));
  const offered: RequestAuthOption[] = choiceAuths
    .map((auth) => ({
      authKey: auth.auth_key,
      label: labelOf(auth),
      sets: sets.byAuth[auth.auth_key] ?? [],
    }))
    .filter((auth) => auth.sets.length > 0);
  // The auth under a set's name tells apart several oauth2 methods; one method needs no mention.
  const several = detail.auths.filter((auth) => auth.type === "oauth2").length > 1;
  const columns = useConnectionRequestColumns({
    authLabel: (authKey) => {
      const auth = detail.auths.find((candidate) => candidate.auth_key === authKey);
      return several && auth ? labelOf(auth) : undefined;
    },
    canCancel: canWrite,
    pendingId: cancel.isPending ? (cancelling?.id ?? null) : null,
    onCancel: setCancelling,
  });

  // A failed read of the sets is shown as it is, never as « create a set first ».
  const reason =
    sets.isLoading || sets.error || offered.length > 0
      ? undefined
      : t(
          can("org-integrations:configure")
            ? "integration.connectionRequests.noSetHintConfigure"
            : "integration.connectionRequests.noSetHint",
        );

  // One deed, drawn in the section's header and in its empty list.
  const request: MenuAction = {
    id: "new-connection-request",
    label: t("integration.connectionRequests.new"),
    icon: Plus,
    onSelect: () => setRequesting(true),
    disabled: sets.isLoading || offered.length === 0,
    reason,
    hidden: !canWrite,
    testId: "connection-request-new",
  };

  return (
    <div className="mt-8" data-testid="connection-requests-list">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h4 className="text-sm font-medium">{t("integration.connectionRequests.title")}</h4>
        {!request.hidden && (
          <DisabledReasonTooltip reason={request.reason}>
            <Button
              type="button"
              variant="outline"
              className={TOOLBAR_ACTION}
              disabled={request.disabled}
              data-testid={request.testId}
              onClick={request.onSelect}
            >
              <Plus />
              {request.label}
            </Button>
          </DisabledReasonTooltip>
        )}
      </div>
      <p className="text-muted-foreground mb-3 text-sm">
        {t("integration.connectionRequests.help")}
      </p>
      {sets.error && (
        <p className="text-destructive mb-3 text-xs" data-testid="connection-request-sets-error">
          {errorMessage(sets.error)}
        </p>
      )}
      <DataTable
        tableId="integration-connection-requests"
        label={t("integration.connectionRequests.title")}
        columns={columns}
        rows={list.data?.requests ?? []}
        rowKey={(row) => row.id}
        isLoading={list.isLoading}
        failure={list.error}
        empty={
          <EmptyState message={t("integration.connectionRequests.empty")} icon={Send} compact>
            <EmptyStateAction action={request} />
          </EmptyState>
        }
      />
      {list.data?.hasMore && (
        <p
          className="text-muted-foreground mt-2 text-xs"
          data-testid="connection-requests-truncated"
        >
          {t("integration.connectionRequests.truncated", { max: CONNECTION_REQUESTS_LIMIT })}
        </p>
      )}
      {requesting && (
        <ConnectionRequestModal
          packageId={packageId}
          manifest={detail.manifest}
          auths={offered}
          onClose={() => setRequesting(false)}
        />
      )}
      <ConfirmModal
        open={cancelling !== null}
        onClose={() => setCancelling(null)}
        title={t("integration.connectionRequests.withdrawTitle")}
        description={t("integration.connectionRequests.withdrawConfirm")}
        confirmLabel={t("integration.connectionRequests.withdraw")}
        isPending={cancel.isPending}
        onConfirm={() => {
          if (!cancelling) return;
          cancel.mutate(
            { params: { path: { id: cancelling.id } } },
            { onSuccess: () => setCancelling(null) },
          );
        }}
      />
    </div>
  );
}
