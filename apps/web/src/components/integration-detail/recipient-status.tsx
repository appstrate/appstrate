// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Badge } from "@appstrate/ui/components/badge";
import type { ConnectionRequestRecipient } from "../../hooks/use-connection-requests";

const STATUS_BADGE = {
  pending: { variant: "pending", label: "integration.connectionRequests.status.pending" },
  fulfilled: { variant: "success", label: "integration.connectionRequests.status.fulfilled" },
  declined: { variant: "failed", label: "integration.connectionRequests.status.declined" },
  unavailable: { variant: "outline", label: "integration.connectionRequests.status.unavailable" },
} as const satisfies Record<
  ConnectionRequestRecipient["status"],
  { variant: "pending" | "success" | "failed" | "outline"; label: string }
>;

/** One recipient: their name and where their answer stands. */
export function RecipientStatus({ recipient }: { recipient: ConnectionRequestRecipient }) {
  const { t } = useTranslation("settings");
  const badge = STATUS_BADGE[recipient.status];
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <span className="relative z-10 truncate text-sm" title={recipient.email}>
        {recipient.name || recipient.email}
      </span>
      <Badge variant={badge.variant} data-testid={`connection-request-status-${recipient.user_id}`}>
        {t(badge.label)}
      </Badge>
    </span>
  );
}
