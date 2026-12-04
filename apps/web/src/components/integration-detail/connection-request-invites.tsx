// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { useLocation, useNavigate } from "react-router-dom";
import { Button } from "@appstrate/ui/components/button";
import { useReceivedConnectionRequests } from "../../hooks/use-connection-requests";
import { modalOpeningState } from "../../hooks/use-url-modal";
import { CONNECT_SCOPES_PARAM, connectRequestParams } from "../../lib/connect-request-params";
import { searchOf } from "../../lib/url-search";
import { ConnectionRequestNotice } from "./connection-request-notice";

/**
 * The requests waiting for the caller on this integration, above its connections: each opens the
 * connect dialog on its permission set, as its notification does. Nothing when there is none; the
 * list is only read for a caller holding `integrations:connect`.
 */
export function ConnectionRequestInvites({ packageId }: { packageId: string }) {
  const { t } = useTranslation("agents");
  const received = useReceivedConnectionRequests();
  const location = useLocation();
  const navigate = useNavigate();
  const requests = (received.data ?? []).filter((r) => r.integration_package_id === packageId);
  if (requests.length === 0) return null;

  return (
    <div className="mb-4 flex flex-col gap-2" data-testid="connection-request-invites">
      {requests.map((request) => (
        <ConnectionRequestNotice
          key={request.id}
          request={request}
          action={
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid={`connection-request-connect-${request.id}`}
              onClick={() =>
                void navigate(
                  {
                    pathname: location.pathname,
                    search: searchOf(
                      connectRequestParams(location.search, request.auth_key, request.id),
                    ),
                    hash: location.hash,
                  },
                  // Opening pushes an entry the dialog's close goes back over.
                  { state: modalOpeningState(location.state, CONNECT_SCOPES_PARAM) },
                )
              }
            >
              {t("detail.integrationConnect")}
            </Button>
          }
        />
      ))}
    </div>
  );
}
