// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect } from "react";
import { useInfiniteQuery, useMutation } from "@tanstack/react-query";
import { keysetPaging, pagedQueryKey } from "@appstrate/ui/keyset-paging";
import { $api, client } from "../api/client";
import { useAllSpaces, useCurrentOrgId, useCurrentSpaceId } from "./use-scope";
import { useOrgScope } from "./use-org-scope";
import { useSpaces } from "./use-spaces";
import { markAllReadIn } from "../lib/mark-all-read";
import { scopeHeader } from "../lib/scoping-headers";
import { isSpaceEnterable } from "../lib/space-lists";
import type { NotificationItem } from "../lib/notification-row";

/**
 * The notification feed — the bell and the history, whatever the address: every space of the
 * organization the reader holds a role in, as the org routes read them. A run's read state rides
 * with the runs (`use-run-reads.ts`).
 *
 * Every write of a notification row, whoever makes it (a failed run, an agent's message, a read),
 * is announced on the change feed (`lib/change-feed.ts`), which re-reads the feed and its count;
 * the poll is the backstop for a feed that is down.
 */
const NOTIFICATION_POLL_INTERVAL_MS = 300_000;

/** The bell shows the latest ones only. */
const BELL_LIMIT = 20;
const HISTORY_PAGE_SIZE = 25;

export function useUnreadCount() {
  const orgId = useCurrentOrgId();
  return $api.useQuery(
    "get",
    "/api/orgs/{orgId}/notifications/unread-count",
    { params: { path: { orgId: orgId ?? "" } } },
    {
      refetchInterval: NOTIFICATION_POLL_INTERVAL_MS,
      enabled: !!orgId,
      select: (d) => d.count,
    },
  );
}

/** The latest notifications, newest first; `enabled: false` reads nothing (the bell while closed). */
export function useNotifications({ unread, enabled }: { unread: boolean; enabled: boolean }) {
  const orgId = useCurrentOrgId();
  return $api.useQuery(
    "get",
    "/api/orgs/{orgId}/notifications",
    {
      params: {
        path: { orgId: orgId ?? "" },
        query: { limit: BELL_LIMIT, unread: unread || undefined },
      },
    },
    {
      refetchInterval: NOTIFICATION_POLL_INTERVAL_MS,
      enabled: enabled && !!orgId,
      select: (page) => page.data,
      // The previous rows stay on screen while the other list loads, never another organization's.
      meta: { orgId },
      placeholderData: (previous, previousQuery) =>
        previousQuery?.meta?.orgId === orgId ? previous : undefined,
    },
  );
}

/** Every notification, newest first, keyset-paged; `types`: of these kinds only. */
export function useNotificationHistory({
  types,
  unread,
}: {
  types: NotificationItem["type"][] | undefined;
  unread: boolean;
}) {
  const orgId = useCurrentOrgId();
  const path = { orgId: orgId ?? "" };
  const query = { limit: HISTORY_PAGE_SIZE, type: types, unread: unread || undefined };
  return useInfiniteQuery({
    queryKey: pagedQueryKey("/api/orgs/{orgId}/notifications", { params: { path, query } }),
    queryFn: async ({ pageParam, signal }) => {
      const { data } = await client.GET("/api/orgs/{orgId}/notifications", {
        params: { path, query: { ...query, startingAfter: pageParam } },
        signal,
      });
      return data!;
    },
    ...keysetPaging,
    refetchInterval: NOTIFICATION_POLL_INTERVAL_MS,
    enabled: !!orgId,
  });
}

/** Under « Tous les espaces » read through the organization, which finds its space. */
export function useNotification(id: string | undefined) {
  const across = useAllSpaces();
  const orgId = useCurrentOrgId();
  const inSpace = useNotificationHere(across ? undefined : id);
  const inOrg = $api.useQuery(
    "get",
    "/api/orgs/{orgId}/notifications/{id}",
    { params: { path: { orgId: orgId ?? "", id: id ?? "" } } },
    { enabled: across && !!orgId && !!id },
  );
  return across ? inOrg : inSpace;
}

/** A notification of the space the page reads in; any other space's is a 404. */
export function useNotificationHere(id: string | undefined) {
  const scope = useOrgScope();
  const spaceId = useCurrentSpaceId();
  return $api.useQuery(
    "get",
    "/api/notifications/{id}",
    { params: { header: scope.header, path: { id: id ?? "" } } },
    { enabled: !!spaceId && !!id },
  );
}

type ReadableNotification = Pick<NotificationItem, "id" | "spaceId" | "read_at">;

/**
 * Marks a notification read, once, in its own space, which the page's address may not name. The
 * organization is named too: the request can leave once the row has led to an address without one.
 * `background`: the reader asked for something else, a failure is not theirs to hear of.
 */
export function useReadNotification({ background }: { background: boolean }) {
  const orgId = useCurrentOrgId();
  const { mutate } = $api.useMutation("put", "/api/notifications/{id}/read", {
    meta: background ? { errorHandledByCaller: true } : {},
  });
  return useCallback(
    ({ id, spaceId, read_at }: ReadableNotification) => {
      if (read_at !== null) return;
      mutate({ params: { header: scopeHeader({ orgId, spaceId }), path: { id } } });
    },
    [orgId, mutate],
  );
}

/** Reads the notification a page shows, once per notification shown unread. */
export function useReadWhenShown(notification: ReadableNotification | null | undefined) {
  const read = useReadNotification({ background: true });
  const { id, spaceId, read_at } = notification ?? {};
  useEffect(() => {
    if (id && spaceId && read_at === null) read({ id, spaceId, read_at });
  }, [id, spaceId, read_at, read]);
}

/**
 * « Tout marquer comme lu »: in every space the reader enters (`markAllReadIn`). `unavailable`
 * while it runs, and until those spaces are known: it would read nothing and say it did.
 */
export function useMarkAllRead() {
  const { data: spaces } = useSpaces();
  const mutation = useMutation({
    mutationFn: () =>
      markAllReadIn(
        (spaces ?? []).filter(isSpaceEnterable).map((space) => space.id),
        (init) => client.PUT("/api/notifications/read-all", init),
      ),
  });
  return { ...mutation, unavailable: mutation.isPending || spaces === undefined };
}
