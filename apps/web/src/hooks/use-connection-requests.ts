// SPDX-License-Identifier: Apache-2.0

/**
 * Connection requests: a space's admins ask members to connect an integration with a permission
 * set (`connection-requests:*`), and a member answers from the connect dialog (`integrations:connect`).
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { $api, client, type components, type paths } from "../api/client";
import { invalidatePaths } from "../lib/query-keys";
import { useSpaceReadScope } from "./use-org-scope";
import { invalidateNotificationQueries } from "./use-notifications";
import { useCurrentSpaceId } from "./use-scope";
import { scopeHeader } from "../lib/scoping-headers";

export type ConnectionRequest = components["schemas"]["ConnectionRequest"];
export type ConnectionRequestRecipient = ConnectionRequest["recipients"][number];
export type ConnectionRequestCandidate = components["schemas"]["ConnectionRequestCandidate"];

/** The request paths, named once: a permission set write also moves them (`use-scope-sets.ts`). */
export const CONNECTION_REQUESTS_PATH = "/api/connection-requests";
export const RECEIVED_CONNECTION_REQUESTS_PATH = "/api/connection-requests/received";
const RECIPIENTS = "/api/connection-requests/recipients";

/** The most recent requests the admin table asks for; past it the table says so. */
export const CONNECTION_REQUESTS_LIMIT = 200;

const select = (envelope: { data: ConnectionRequest[] }) => envelope.data;

/** The space's most recent requests for one integration, for its admins, and whether older ones exist. */
export function useConnectionRequests(packageId: string) {
  const scope = useSpaceReadScope("connection-requests:read");
  return $api.useQuery(
    "get",
    CONNECTION_REQUESTS_PATH,
    {
      params: {
        query: { packageId, limit: CONNECTION_REQUESTS_LIMIT },
        header: scope.header,
      },
    },
    {
      enabled: scope.enabled,
      select: (envelope) => ({ requests: envelope.data, hasMore: envelope.hasMore }),
    },
  );
}

/** The members the server accepts as recipients of a request in the working space. */
export function useConnectionRequestRecipients() {
  const scope = useSpaceReadScope("connection-requests:write");
  return $api.useQuery(
    "get",
    RECIPIENTS,
    { params: { header: scope.header } },
    {
      enabled: scope.enabled,
      select: (envelope: { data: ConnectionRequestCandidate[] }) => envelope.data,
    },
  );
}

/** The caller's own pending requests in the space (each holds the caller alone in `recipients`). */
export function useReceivedConnectionRequests() {
  const scope = useSpaceReadScope("integrations:connect");
  return $api.useQuery(
    "get",
    RECEIVED_CONNECTION_REQUESTS_PATH,
    { params: { header: scope.header } },
    { enabled: scope.enabled, select },
  );
}

/** A cancellation or a refusal (`notices`) also removes the recipient's notice. */
function useInvalidateRequests({ notices }: { notices: boolean }) {
  const qc = useQueryClient();
  return () => {
    void invalidatePaths(qc, [CONNECTION_REQUESTS_PATH, RECEIVED_CONNECTION_REQUESTS_PATH]);
    if (notices) invalidateNotificationQueries(qc);
  };
}

type CreateConnectionRequestBody =
  paths[typeof CONNECTION_REQUESTS_PATH]["post"]["requestBody"]["content"]["application/json"];

/** A request is the page's space's (under « Tous les espaces », the one the page reads in). */
export function useCreateConnectionRequest() {
  const spaceId = useCurrentSpaceId();
  return useMutation({
    // The form shows a recipient the server refuses under the field.
    meta: { errorHandledByCaller: true },
    mutationFn: async ({ body }: { body: CreateConnectionRequestBody }) => {
      const { data } = await client.POST(CONNECTION_REQUESTS_PATH, {
        params: { header: scopeHeader({ spaceId }) },
        body,
      });
      return data;
    },
    onSuccess: useInvalidateRequests({ notices: false }),
  });
}

type RequestPath = { params: { path: { id: string } } };

export function useCancelConnectionRequest() {
  const spaceId = useCurrentSpaceId();
  return useMutation({
    mutationFn: async ({ params }: RequestPath) => {
      await client.DELETE("/api/connection-requests/{id}", {
        params: { ...params, header: scopeHeader({ spaceId }) },
      });
    },
    onSuccess: useInvalidateRequests({ notices: true }),
  });
}

/** Declined where the request was received: the page's space. */
export function useDeclineConnectionRequest() {
  const spaceId = useCurrentSpaceId();
  return useMutation({
    mutationFn: async ({ params }: RequestPath) => {
      await client.POST("/api/connection-requests/{id}/decline", {
        params: { ...params, header: scopeHeader({ spaceId }) },
      });
    },
    onSuccess: useInvalidateRequests({ notices: true }),
  });
}
