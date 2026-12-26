// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect } from "react";
import { useInfiniteQuery, useMutation } from "@tanstack/react-query";
import { keysetPaging, pagedQueryKey } from "@appstrate/ui/keyset-paging";
import { $api, client } from "../api/client";
import { useAllSpaces, useCurrentOrgId, useCurrentSpaceId } from "./use-scope";
import { useOrgScope } from "./use-org-scope";
import { useRowSpaceGrants } from "./use-permissions";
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

type ReadableNotification = Pick<NotificationItem, "id" | "type" | "spaceId" | "read_at">;

/**
 * Whether a notification stays unread whatever its reader does with it: a question asks until it is
 * settled. One who may not run agents in its space settles none, and reads theirs as any other.
 */
export function useIsNotificationHeld(): (
  notification: Pick<ReadableNotification, "type" | "spaceId">,
) => boolean {
  const grants = useRowSpaceGrants();
  return useCallback(
    ({ type, spaceId }) => type === "run_input_required" && grants(spaceId, "agents:run"),
    [grants],
  );
}

/**
 * Marks a notification read, once, in its own space, which the page's address may not name; nothing
 * for one held unread ({@link useIsNotificationHeld}). The organization is named too: the request can
 * leave once the row has led to an address without one.
 * `background`: the reader asked for something else, a failure is not theirs to hear of.
 */
export function useReadNotification({ background }: { background: boolean }) {
  const orgId = useCurrentOrgId();
  const { mutate } = $api.useMutation("put", "/api/notifications/{id}/read", {
    meta: background ? { errorHandledByCaller: true } : {},
  });
  const isHeld = useIsNotificationHeld();
  return useCallback(
    (notification: ReadableNotification) => {
      const { id, spaceId, read_at } = notification;
      if (read_at !== null || isHeld(notification)) return;
      mutate({ params: { header: scopeHeader({ orgId, spaceId }), path: { id } } });
    },
    [orgId, mutate, isHeld],
  );
}

export function useReadWhenShown(notification: ReadableNotification | null | undefined) {
  const read = useReadNotification({ background: true });
  const { id, type, spaceId, read_at } = notification ?? {};
  useEffect(() => {
    if (id && type && spaceId && read_at === null) read({ id, type, spaceId, read_at });
  }, [id, type, spaceId, read_at, read]);
}

/**
 * `unavailable` when it would read nothing: until the spaces are known, and while every unread
 * notification is one of `shown` held unread ({@link useIsNotificationHeld}).
 */
export function useMarkAllRead(shown: readonly ReadableNotification[]) {
  const { data: spaces } = useSpaces();
  const { data: unread = 0 } = useUnreadCount();
  const isHeld = useIsNotificationHeld();
  const held = shown.filter((row) => row.read_at === null && isHeld(row)).length;
  const mutation = useMutation({
    mutationFn: () =>
      markAllReadIn(
        (spaces ?? []).filter(isSpaceEnterable).map((space) => space.id),
        (init) => client.PUT("/api/notifications/read-all", init),
      ),
  });
  const nothingToRead = spaces === undefined || (unread > 0 && held >= unread);
  return { ...mutation, unavailable: mutation.isPending || nothingToRead };
}
