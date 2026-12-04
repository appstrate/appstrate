// SPDX-License-Identifier: Apache-2.0

/**
 * Connection requests: a space governor asks members to connect an integration auth, with a scope
 * set as the expected permissions. A recipient's answer is stored on their row: `declined_at`, or
 * `fulfilled_at` plus the covering connection ({@link settleRecipients}); {@link recipientStatus}
 * reads it.
 */

import { and, asc, desc, eq, exists, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  connectionRequestRecipients,
  connectionRequests,
  integrationConnections,
  integrationScopeSets,
  user,
} from "@appstrate/db/schema";
import {
  authRequiredScopes,
  partitionScopesByAuthCatalog,
  scopesNotCovered,
  type IntegrationManifest,
} from "@appstrate/core/integration";
import { notFound, validationFailed } from "../lib/errors.ts";
import { isUuid } from "../lib/db-helpers.ts";
import { toISO, toISORequired } from "../lib/date-helpers.ts";
import { listSpacePermissionHolders } from "../lib/space-role.ts";
import type { SpaceScope } from "../lib/scope.ts";
import { usableByAnyUserInSpace } from "./connection-reach.ts";
import { readIntegrationManifestForConnect } from "./integration-service.ts";
import {
  deleteConnectionRequestNotices,
  insertUserNotifications,
  readConnectionRequestNotice,
} from "./state/notifications.ts";

/** The requests a set's re-notification reads per page. */
const RENOTIFY_PAGE = 200;

type RecipientStatus = "pending" | "fulfilled" | "declined" | "unavailable";

interface ConnectionRequestRecipientWire {
  userId: string;
  name: string;
  email: string;
  status: RecipientStatus;
  declined_at: string | null;
  fulfilled_at: string | null;
}

interface ConnectionRequestWire {
  id: string;
  integration_package_id: string;
  auth_key: string;
  scope_set: { id: string; name: string };
  message: string | null;
  created_by_name: string | null;
  createdAt: string;
  recipients: ConnectionRequestRecipientWire[];
}

/**
 * The scopes `granted` lacks of what a request expects: the auth's `required_scopes` and the set's
 * scopes the catalog still lists. A non-oauth2 auth carries no scopes, so nothing is missing.
 */
export function missingScopesOfRequest(input: {
  manifest: IntegrationManifest;
  authKey: string;
  setScopes: readonly string[];
  granted: readonly string[];
}): string[] {
  const { manifest, authKey } = input;
  const auth = manifest.auths?.[authKey];
  if (auth?.type !== "oauth2") return [];
  const expected = [
    ...authRequiredScopes(manifest, authKey),
    ...partitionScopesByAuthCatalog(auth, input.setScopes).declared,
  ];
  return scopesNotCovered(expected, input.granted, manifest, authKey);
}

/**
 * The id of the connection that covers a request, when one does: a healthy connection (of the
 * recipient, of the request's integration and auth, reachable in its space) holding the auth's
 * `required_scopes` and the set's scopes the catalog still lists. With no manifest to judge them
 * against (the integration is no longer usable here) nothing covers.
 */
export function coveringConnectionId(input: {
  manifest: IntegrationManifest | null;
  authKey: string;
  setScopes: readonly string[];
  connections: readonly Pick<
    typeof integrationConnections.$inferSelect,
    "id" | "scopesGranted" | "needsReconnection"
  >[];
}): string | null {
  const { manifest } = input;
  if (manifest === null) return null;
  const covering = input.connections.find(
    (connection) =>
      !connection.needsReconnection &&
      missingScopesOfRequest({
        manifest,
        authKey: input.authKey,
        setScopes: input.setScopes,
        granted: connection.scopesGranted,
      }).length === 0,
  );
  return covering?.id ?? null;
}

/**
 * The one rule of a recipient's state, for every reader: `fulfilled` once `fulfilledAt` is stored
 * (connecting after a decline answers the request, so it wins over `declinedAt`); else `declined`
 * when `declinedAt` is set; else `unavailable` when they can no longer connect in the space (no
 * longer a holder of `integrations:connect`); else `pending`.
 */
export function recipientStatus(input: {
  fulfilledAt: Date | null;
  declinedAt: Date | null;
  canConnect: boolean;
}): RecipientStatus {
  if (input.fulfilledAt !== null) return "fulfilled";
  if (input.declinedAt !== null) return "declined";
  return input.canConnect ? "pending" : "unavailable";
}

interface RequestView {
  wire: ConnectionRequestWire;
  /** The manifest's display name, for the notice. */
  integrationName: string;
}

interface ViewFilter {
  packageId?: string;
  ids?: readonly string[];
  scopeSetId?: string;
  authKey?: string;
  /** Only the requests this user still has to answer (neither declined nor fulfilled), and only their own recipient row. */
  pendingForUserId?: string;
  /** Only the requests with a recipient who has neither declined nor fulfilled. */
  hasPendingRecipient?: boolean;
}

async function manifestOrNull(scope: SpaceScope, packageId: string) {
  const read = await readIntegrationManifestForConnect(scope, packageId);
  return read.ok ? read.manifest : null;
}

/**
 * Requests of the space with their recipients' state: two reads for the page, plus one manifest
 * load per distinct integration it holds.
 */
async function loadViews(
  scope: SpaceScope,
  filter: ViewFilter,
  page: { limit: number; offset: number },
): Promise<{ views: RequestView[]; hasMore: boolean }> {
  const { orgId, spaceId } = scope;
  const rows = await db
    .select({
      id: connectionRequests.id,
      packageId: connectionRequests.packageId,
      authKey: connectionRequests.authKey,
      message: connectionRequests.message,
      createdAt: connectionRequests.createdAt,
      scopeSetId: integrationScopeSets.id,
      scopeSetName: integrationScopeSets.name,
      scopeSetScopes: integrationScopeSets.scopes,
      createdByName: user.name,
    })
    .from(connectionRequests)
    .innerJoin(integrationScopeSets, eq(integrationScopeSets.id, connectionRequests.scopeSetId))
    .leftJoin(user, eq(user.id, connectionRequests.createdBy))
    .where(
      and(
        eq(connectionRequests.orgId, orgId),
        eq(connectionRequests.spaceId, spaceId),
        filter.packageId === undefined
          ? undefined
          : eq(connectionRequests.packageId, filter.packageId),
        filter.ids === undefined ? undefined : inArray(connectionRequests.id, [...filter.ids]),
        filter.scopeSetId === undefined
          ? undefined
          : eq(connectionRequests.scopeSetId, filter.scopeSetId),
        filter.authKey === undefined ? undefined : eq(connectionRequests.authKey, filter.authKey),
        filter.pendingForUserId === undefined && !filter.hasPendingRecipient
          ? undefined
          : exists(
              db
                .select({ one: sql`1` })
                .from(connectionRequestRecipients)
                .where(
                  and(
                    eq(connectionRequestRecipients.requestId, connectionRequests.id),
                    filter.pendingForUserId === undefined
                      ? undefined
                      : eq(connectionRequestRecipients.userId, filter.pendingForUserId),
                    isNull(connectionRequestRecipients.declinedAt),
                    isNull(connectionRequestRecipients.fulfilledAt),
                  ),
                ),
            ),
      ),
    )
    .orderBy(desc(connectionRequests.createdAt), desc(connectionRequests.id))
    .limit(page.limit + 1)
    .offset(page.offset);
  const hasMore = rows.length > page.limit;
  const pageRows = hasMore ? rows.slice(0, page.limit) : rows;
  if (pageRows.length === 0) return { views: [], hasMore };

  const recipientRows = await db
    .select({
      requestId: connectionRequestRecipients.requestId,
      userId: connectionRequestRecipients.userId,
      declinedAt: connectionRequestRecipients.declinedAt,
      fulfilledAt: connectionRequestRecipients.fulfilledAt,
      name: user.name,
      email: user.email,
    })
    .from(connectionRequestRecipients)
    .innerJoin(user, eq(user.id, connectionRequestRecipients.userId))
    .where(
      and(
        inArray(
          connectionRequestRecipients.requestId,
          pageRows.map((r) => r.id),
        ),
        filter.pendingForUserId === undefined
          ? undefined
          : eq(connectionRequestRecipients.userId, filter.pendingForUserId),
      ),
    )
    .orderBy(user.name, user.email);

  const packageIds = [...new Set(pageRows.map((r) => r.packageId))];
  const manifests = new Map(
    await Promise.all(packageIds.map(async (id) => [id, await manifestOrNull(scope, id)] as const)),
  );

  const holders = new Set(await listSpacePermissionHolders(spaceId, "integrations", "connect"));
  const recipientsByRequest = Map.groupBy(recipientRows, (r) => r.requestId);

  const views = pageRows.map((row): RequestView => {
    const manifest = manifests.get(row.packageId) ?? null;
    const recipients = (recipientsByRequest.get(row.id) ?? []).map(
      (r): ConnectionRequestRecipientWire => ({
        userId: r.userId,
        name: r.name,
        email: r.email,
        status: recipientStatus({
          fulfilledAt: r.fulfilledAt,
          declinedAt: r.declinedAt,
          canConnect: holders.has(r.userId),
        }),
        declined_at: toISO(r.declinedAt),
        fulfilled_at: toISO(r.fulfilledAt),
      }),
    );
    return {
      integrationName: manifest?.display_name ?? row.packageId,
      wire: {
        id: row.id,
        integration_package_id: row.packageId,
        auth_key: row.authKey,
        scope_set: { id: row.scopeSetId, name: row.scopeSetName },
        message: row.message,
        created_by_name: row.createdByName,
        createdAt: toISORequired(row.createdAt),
        recipients,
      },
    };
  });
  return { views, hasMore };
}

export async function listConnectionRequests(
  scope: SpaceScope,
  filter: { packageId?: string; limit: number; offset: number },
): Promise<{ data: ConnectionRequestWire[]; hasMore: boolean }> {
  const { views, hasMore } = await loadViews(
    scope,
    { packageId: filter.packageId },
    { limit: filter.limit, offset: filter.offset },
  );
  return { data: views.map((v) => v.wire), hasMore };
}

/** The caller's own requests still waiting for them, each holding only the caller as recipient. */
export async function listReceivedConnectionRequests(
  scope: SpaceScope,
  userId: string,
  page: { limit: number; offset: number },
): Promise<{ data: ConnectionRequestWire[]; hasMore: boolean }> {
  const { views, hasMore } = await loadViews(scope, { pendingForUserId: userId }, page);
  return { data: views.map((v) => v.wire), hasMore };
}

interface ConnectionRequestCandidate {
  userId: string;
  name: string;
  email: string;
}

/**
 * The members a request can be addressed to: the holders of `integrations:connect` in the space.
 * The one list, offered by the picker and enforced on create.
 */
export async function listConnectionRequestCandidates(
  spaceId: string,
): Promise<ConnectionRequestCandidate[]> {
  const holderIds = await listSpacePermissionHolders(spaceId, "integrations", "connect");
  if (holderIds.length === 0) return [];
  return db
    .select({ userId: user.id, name: user.name, email: user.email })
    .from(user)
    .where(inArray(user.id, holderIds))
    .orderBy(user.name, user.email);
}

interface ConnectionRequestInput {
  packageId: string;
  authKey: string;
  scopeSetId: string;
  recipientUserIds: readonly string[];
  message: string | null;
}

export async function createConnectionRequest(
  scope: SpaceScope,
  actorUserId: string,
  input: ConnectionRequestInput,
): Promise<ConnectionRequestWire> {
  const { orgId, spaceId } = scope;
  const read = await readIntegrationManifestForConnect(scope, input.packageId);
  if (!read.ok) {
    throw notFound(
      read.reason === "no_usable_version"
        ? `Integration '${input.packageId}' has no usable published version to connect through: publish one`
        : `Integration '${input.packageId}' not found in this organization`,
    );
  }
  const { manifest } = read;
  if (!manifest.auths?.[input.authKey]) {
    throw notFound(`Integration '${manifest.name}' has no auth '${input.authKey}'`);
  }
  // One refusal for a stranger, a non-member and a member who cannot connect: the body does not
  // tell who belongs to the organization.
  const holders = new Set(await listSpacePermissionHolders(spaceId, "integrations", "connect"));
  const refused = input.recipientUserIds.filter((id) => !holders.has(id));
  if (refused.length > 0) {
    throw validationFailed([
      {
        field: "recipient_user_ids",
        code: "recipient_cannot_connect",
        title: "Recipient Cannot Connect",
        message: "Every recipient must be a member of this space allowed to connect integrations",
      },
    ]);
  }

  const requestId = await db.transaction(async (tx) => {
    // Read under a share lock: a concurrent deletion of the set waits for this insert (and then
    // cascades it) or has already happened (a 404 here, not a foreign-key failure).
    const [set] = await tx
      .select({ id: integrationScopeSets.id })
      .from(integrationScopeSets)
      .where(
        and(
          eq(integrationScopeSets.id, input.scopeSetId),
          eq(integrationScopeSets.orgId, orgId),
          eq(integrationScopeSets.packageId, input.packageId),
          eq(integrationScopeSets.authKey, input.authKey),
        ),
      )
      .for("share");
    if (!set) throw notFound("Scope set not found");
    const [row] = await tx
      .insert(connectionRequests)
      .values({
        orgId,
        spaceId,
        packageId: input.packageId,
        authKey: input.authKey,
        scopeSetId: set.id,
        message: input.message,
        createdBy: actorUserId,
      })
      .returning({ id: connectionRequests.id });
    await tx
      .insert(connectionRequestRecipients)
      .values(input.recipientUserIds.map((userId) => ({ requestId: row!.id, userId })));
    return row!.id;
  });

  // A recipient who already holds a covering connection has answered.
  await settleRecipients({ orgId, requestIds: [requestId] });
  const {
    views: [view],
  } = await loadViews(scope, { ids: [requestId] }, { limit: 1, offset: 0 });
  if (!view) throw notFound("Connection request not found");
  await notifyPendingRecipients(scope, view);
  return view.wire;
}

/**
 * Notify the recipients a request still waits for; one already holding an unread notice gets none.
 * The notices are written while the request row is share-locked: a request cancelled or cascaded
 * away meanwhile gets none, and one deleted after waits for them and removes them with it.
 */
async function notifyPendingRecipients(scope: SpaceScope, view: RequestView): Promise<void> {
  const { wire } = view;
  const recipientUserIds = wire.recipients
    .filter((r) => r.status === "pending")
    .map((r) => r.userId);
  if (recipientUserIds.length === 0) return;
  await db.transaction(async (tx) => {
    const [held] = await tx
      .select({ id: connectionRequests.id })
      .from(connectionRequests)
      .where(requestFilter(scope, wire.id))
      .for("share");
    if (!held) return;
    await insertUserNotifications(
      "connection_requested",
      {
        orgId: scope.orgId,
        spaceId: scope.spaceId,
        recipientUserIds,
        payload: {
          packageId: wire.integration_package_id,
          integration_name: view.integrationName,
          request_id: wire.id,
          auth_key: wire.auth_key,
          scope_set_id: wire.scope_set.id,
          scope_set_name: wire.scope_set.name,
          requested_by_name: wire.created_by_name ?? "",
        },
      },
      tx,
    );
  });
}

/**
 * The scopes of a set changed, and with them what each of its requests expects: every recipient is
 * judged again, and those who no longer cover theirs are asked again, in every space holding one.
 */
export async function renotifyScopeSetRequests(orgId: string, scopeSetId: string): Promise<void> {
  await settleRecipients({ orgId, scopeSetId, reevaluate: true });
  const spaces = await db
    .selectDistinct({ spaceId: connectionRequests.spaceId })
    .from(connectionRequests)
    .where(and(eq(connectionRequests.orgId, orgId), eq(connectionRequests.scopeSetId, scopeSetId)));
  for (const { spaceId } of spaces) {
    const scope = { orgId, spaceId };
    for (let offset = 0; ; offset += RENOTIFY_PAGE) {
      const { views, hasMore } = await loadViews(
        scope,
        { scopeSetId, hasPendingRecipient: true },
        { limit: RENOTIFY_PAGE, offset },
      );
      for (const view of views) await notifyPendingRecipients(scope, view);
      if (!hasMore) break;
    }
  }
}

interface SettleFilter {
  orgId: string;
  userId?: string;
  requestIds?: readonly string[];
  scopeSetId?: string;
  packageId?: string;
  authKey?: string;
  /** Also judge recipients already fulfilled, and clear those whose connection no longer covers. */
  reevaluate?: boolean;
}

/**
 * Store who covers what: each matching recipient without an answer whose connection covers the
 * request gets `fulfilled_at` and that connection, and its notice is read. A recipient holding
 * only a connection that covers less keeps asking. Declined recipients are judged too (connecting
 * after a decline answers the request).
 */
async function settleRecipients(filter: SettleFilter): Promise<void> {
  const { orgId } = filter;
  const rows = await db
    .select({
      requestId: connectionRequestRecipients.requestId,
      userId: connectionRequestRecipients.userId,
      fulfilledAt: connectionRequestRecipients.fulfilledAt,
      spaceId: connectionRequests.spaceId,
      packageId: connectionRequests.packageId,
      authKey: connectionRequests.authKey,
      setScopes: integrationScopeSets.scopes,
    })
    .from(connectionRequestRecipients)
    .innerJoin(connectionRequests, eq(connectionRequests.id, connectionRequestRecipients.requestId))
    .innerJoin(integrationScopeSets, eq(integrationScopeSets.id, connectionRequests.scopeSetId))
    .where(
      and(
        eq(connectionRequests.orgId, orgId),
        filter.userId === undefined
          ? undefined
          : eq(connectionRequestRecipients.userId, filter.userId),
        filter.requestIds === undefined
          ? undefined
          : inArray(connectionRequests.id, [...filter.requestIds]),
        filter.scopeSetId === undefined
          ? undefined
          : eq(connectionRequests.scopeSetId, filter.scopeSetId),
        filter.packageId === undefined
          ? undefined
          : eq(connectionRequests.packageId, filter.packageId),
        filter.authKey === undefined ? undefined : eq(connectionRequests.authKey, filter.authKey),
        filter.reevaluate ? undefined : isNull(connectionRequestRecipients.fulfilledAt),
      ),
    );
  if (rows.length === 0) return;

  const connectionsBySpace = new Map<
    string,
    Map<
      string,
      Pick<
        typeof integrationConnections.$inferSelect,
        "id" | "scopesGranted" | "needsReconnection"
      >[]
    >
  >();
  for (const [spaceId, spaceRows] of Map.groupBy(rows, (r) => r.spaceId)) {
    const userIds = [...new Set(spaceRows.map((r) => r.userId))];
    const packageIds = [...new Set(spaceRows.map((r) => r.packageId))];
    const found = await db
      .select({
        id: integrationConnections.id,
        userId: integrationConnections.userId,
        integrationId: integrationConnections.integrationId,
        authKey: integrationConnections.authKey,
        scopesGranted: integrationConnections.scopesGranted,
        needsReconnection: integrationConnections.needsReconnection,
      })
      .from(integrationConnections)
      .where(
        and(
          inArray(integrationConnections.integrationId, packageIds),
          usableByAnyUserInSpace(spaceId, userIds),
          inArray(integrationConnections.userId, userIds),
        ),
      )
      .orderBy(asc(integrationConnections.createdAt), asc(integrationConnections.id));
    connectionsBySpace.set(
      spaceId,
      Map.groupBy(found, (c) => `${c.userId}|${c.integrationId}|${c.authKey}`),
    );
  }

  const manifests = new Map<string, IntegrationManifest | null>();
  for (const row of rows) {
    const manifestKey = `${row.spaceId}|${row.packageId}`;
    if (!manifests.has(manifestKey)) {
      manifests.set(
        manifestKey,
        await manifestOrNull({ orgId, spaceId: row.spaceId }, row.packageId),
      );
    }
    const connectionId = coveringConnectionId({
      manifest: manifests.get(manifestKey) ?? null,
      authKey: row.authKey,
      setScopes: row.setScopes,
      connections:
        connectionsBySpace.get(row.spaceId)?.get(`${row.userId}|${row.packageId}|${row.authKey}`) ??
        [],
    });
    const target = and(
      eq(connectionRequestRecipients.requestId, row.requestId),
      eq(connectionRequestRecipients.userId, row.userId),
    );
    if (connectionId !== null && row.fulfilledAt === null) {
      const written = await db
        .update(connectionRequestRecipients)
        .set({ fulfilledAt: new Date(), fulfilledConnectionId: connectionId })
        .where(and(target, isNull(connectionRequestRecipients.fulfilledAt)))
        .returning({ userId: connectionRequestRecipients.userId });
      if (written.length > 0)
        await readConnectionRequestNotice(db, orgId, row.requestId, row.userId);
    } else if (connectionId === null && row.fulfilledAt !== null && filter.reevaluate) {
      await db
        .update(connectionRequestRecipients)
        .set({ fulfilledAt: null, fulfilledConnectionId: null })
        .where(and(target, isNotNull(connectionRequestRecipients.fulfilledAt)));
    }
  }
}

/**
 * A member connected an integration auth: the requests that connection covers are stored as
 * fulfilled for them, and their notices read. A request it leaves uncovered (fewer scopes than the
 * set asks for) keeps asking.
 */
export async function settleFulfilledRequestNotices(params: {
  orgId: string;
  userId: string;
  packageId: string;
  authKey: string;
}): Promise<void> {
  await settleRecipients(params);
}

function requestFilter(scope: SpaceScope, requestId: string): SQL {
  return and(
    eq(connectionRequests.id, requestId),
    eq(connectionRequests.orgId, scope.orgId),
    eq(connectionRequests.spaceId, scope.spaceId),
  )!;
}

/** Delete a request of the space with its notices; returns what it was, for the audit. */
export async function cancelConnectionRequest(
  scope: SpaceScope,
  requestId: string,
): Promise<{ packageId: string; authKey: string; scopeSetId: string }> {
  if (!isUuid(requestId)) throw notFound("Connection request not found");
  return db.transaction(async (tx) => {
    const [row] = await tx
      .delete(connectionRequests)
      .where(requestFilter(scope, requestId))
      .returning({
        packageId: connectionRequests.packageId,
        authKey: connectionRequests.authKey,
        scopeSetId: connectionRequests.scopeSetId,
      });
    if (!row) throw notFound("Connection request not found");
    await deleteConnectionRequestNotices(tx, scope.orgId, { key: "request_id", value: requestId });
    return row;
  });
}

/** The caller turns a request down. A request they are not a recipient of is a 404. */
export async function declineConnectionRequest(
  scope: SpaceScope,
  requestId: string,
  userId: string,
): Promise<void> {
  if (!isUuid(requestId)) throw notFound("Connection request not found");
  await db.transaction(async (tx) => {
    const declined = await tx
      .update(connectionRequestRecipients)
      .set({ declinedAt: sql`COALESCE(${connectionRequestRecipients.declinedAt}, now())` })
      .where(
        and(
          eq(connectionRequestRecipients.requestId, requestId),
          eq(connectionRequestRecipients.userId, userId),
          inArray(
            connectionRequestRecipients.requestId,
            tx
              .select({ id: connectionRequests.id })
              .from(connectionRequests)
              .where(requestFilter(scope, requestId)),
          ),
        ),
      )
      .returning({ userId: connectionRequestRecipients.userId });
    if (declined.length === 0) throw notFound("Connection request not found");
    await readConnectionRequestNotice(tx, scope.orgId, requestId, userId);
  });
}
