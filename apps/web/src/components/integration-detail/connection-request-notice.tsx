// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
import type { ConnectionRequest } from "../../hooks/use-connection-requests";

/** On top of the connect dialog a request opened: who asks, for which permission set, and their message. */
export function ConnectionRequestNotice({ request }: { request: ConnectionRequest }) {
  const { t } = useTranslation("settings");
  return (
    <Alert variant="info" className="mb-4" data-testid="connection-request-notice">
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
