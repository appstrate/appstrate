// SPDX-License-Identifier: Apache-2.0

/**
 * Connection requests: a space's admins ask members to connect an integration with a permission
 * set (`connection-requests:*`), and a member answers from the connect dialog (`integrations:connect`).
 */

import { useQueryClient } from "@tanstack/react-query";
import { $api, type components } from "../api/client";
import { invalidatePaths } from "../lib/query-keys";
import { useSpaceReadScope } from "./use-org-scope";
import { invalidateNotificationQueries } from "./use-notifications";

export type ConnectionRequest = components["schemas"]["ConnectionRequest"];
export type ConnectionRequestRecipient = ConnectionRequest["recipients"][number];

const LIST = "/api/connection-requests";
const RECEIVED = "/api/connection-requests/received";

const select = (envelope: { data: ConnectionRequest[] }) => envelope.data;

/** The space's requests for one integration, for its admins. */
export function useConnectionRequests(packageId: string) {
  const scope = useSpaceReadScope("connection-requests:read");
  return $api.useQuery(
    "get",
    LIST,
    { params: { query: { integration_package_id: packageId }, header: scope.header } },
    { enabled: scope.enabled, select },
  );
}

/** The caller's own pending requests in the space (each holds the caller alone in `recipients`). */
export function useReceivedConnectionRequests() {
  const scope = useSpaceReadScope("integrations:connect");
  return $api.useQuery(
    "get",
    RECEIVED,
    { params: { header: scope.header } },
    { enabled: scope.enabled, select },
  );
}

/** A write moves both lists. */
function useInvalidateRequests() {
  const qc = useQueryClient();
  return () => {
    void invalidatePaths(qc, [LIST, RECEIVED]);
  };
}

/** A cancellation or a refusal also removes the recipient's notice. */
function useInvalidateRequestsAndNotices() {
  const qc = useQueryClient();
  const invalidate = useInvalidateRequests();
  return () => {
    invalidate();
    invalidateNotificationQueries(qc);
  };
}

export function useCreateConnectionRequest() {
  return $api.useMutation("post", LIST, {
    // The form shows a recipient the server refuses under the field.
    meta: { errorHandledByCaller: true },
    onSuccess: useInvalidateRequests(),
  });
}

export function useCancelConnectionRequest() {
  return $api.useMutation("delete", "/api/connection-requests/{id}", {
    onSuccess: useInvalidateRequestsAndNotices(),
  });
}

export function useDeclineConnectionRequest() {
  return $api.useMutation("post", "/api/connection-requests/{id}/decline", {
    onSuccess: useInvalidateRequestsAndNotices(),
  });
}
