// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
import type { ConnectionRequest } from "../../hooks/use-connection-requests";

/** A request waiting for the caller: who asks, for which permission set, and their message. */
export function ConnectionRequestNotice({
  request,
  action,
  className,
}: {
  request: ConnectionRequest;
  /** The one control at the notice's end. */
  action?: ReactNode;
  className?: string;
}) {
  const { t } = useTranslation("settings");
  return (
    <Alert
      variant="info"
      className={className}
      action={action}
      data-testid="connection-request-notice"
    >
      <AlertTitle>
        {t("integration.connectionRequests.notice", {
          name: request.created_by_name ?? t("integration.connectionRequests.someone"),
          set: request.scope_set.name,
        })}
      </AlertTitle>
      {request.message && (
        <AlertDescription className="break-words whitespace-pre-line">
          {request.message}
        </AlertDescription>
      )}
    </Alert>
  );
}
