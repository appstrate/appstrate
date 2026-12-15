// SPDX-License-Identifier: Apache-2.0

import { Hono } from "hono";
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import { and, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import {
  addLoadingChangeSubscriber,
  addOrgSubscriber,
  addSubscriber,
  beginStreamAuthorization,
  ORG_STREAM_CHANNELS,
  removeSubscriber,
  REALTIME_CHANNELS,
} from "../services/realtime.ts";
import type {
  OrgStreamGrants,
  RealtimeEvent,
  RealtimeChannel,
  StreamCredential,
  StreamIdentity,
} from "../services/realtime.ts";
import { ApiError, forbidden, notFound, unauthorized } from "../lib/errors.ts";
import { API_KEY_PREFIX, validateApiKey } from "../services/api-keys.ts";
import { getOrgMember, getUserOrganizations } from "../services/organizations.ts";
import { ceilingAllows, effectivePermissions, toScopeCeiling } from "../lib/permissions.ts";
import {
  resolveSpaceRole,
  type PersonalSpaceDefaultColumns,
  type SpaceMemberRow,
} from "../lib/space-role.ts";
import { loadSpaceAccess, type SpaceContextRow } from "../lib/space-lookup.ts";
import {
  callerPersonalOwnerId,
  effectiveInSpace,
  orgHalfFor,
  personaFor,
  personaSpaceMember,
  validateViewAs,
  type ViewAsPersona,
} from "../lib/view-as.ts";
import { readableSpacesAcross } from "../lib/reachable-spaces.ts";
import { principalGrants } from "../lib/principal-permissions.ts";
import { canReadEveryRun } from "../lib/run-visibility.ts";
import {
  CHAT_READ_PERMISSION,
  mayFollowRun,
  subscribedChannels,
  type RealtimeCaller,
} from "../services/realtime-access.ts";
import {
  canReadRuns,
  reportPermissionDenial,
  RUNS_READ_PERMISSIONS,
  VIEW_AS_ACTIVE_HEADER,
  VIEW_AS_HEADER,
  VIEW_AS_QUERY,
} from "@appstrate/core/permissions";
import { logger } from "../lib/logger.ts";
import { MAX_STREAMS_PER_PRINCIPAL, RECONNECT_RETRY_MS } from "../lib/realtime-limits.ts";
import { isInternalDispatch } from "../lib/internal-dispatch.ts";
import { getSessionForwardingCookies, sessionRealmOf } from "../lib/auth-cookies.ts";
import type { AppEnv, OrgRole } from "../types/index.ts";

/**
 * Hard cap on frames queued for one subscriber before we give up on it.
 *
 * Sized well above any legitimate burst: the loudest producer is `run_log`
 * on a verbose single-run stream, and a run that emits 2 000 unread log
 * frames faster than the socket accepts them is a consumer that has stopped
 * reading, not a fast run.
 */
const MAX_PENDING_EVENTS = 2_000;

/**
 * How long a single frame write may stay unsettled before the connection is
 * treated as dead. Generous on purpose — frames are small and the keep-alive
 * period is 30 s, so exceeding this means the peer is not draining at all.
 */
const WRITE_DEADLINE_MS = 60_000;

const STREAM_LIMIT_RETRY_AFTER_SECONDS = 30;

/** `setTimeout` holds at most 2^31-1 ms; a credential expiring later ends the stream then. */
const MAX_TIMER_MS = 2 ** 31 - 1;

const openStreamsByPrincipal = new Map<string, number>();

/** Take one of the principal's stream slots, or refuse with 429; the release frees it once. */
function acquireStreamSlot(principal: string): () => void {
  const held = openStreamsByPrincipal.get(principal) ?? 0;
  if (held >= MAX_STREAMS_PER_PRINCIPAL) {
    throw new ApiError({
      status: 429,
      code: "too_many_streams",
      title: "Too Many Streams",
      detail: `At most ${MAX_STREAMS_PER_PRINCIPAL} realtime streams may be open at once for one user or API key; close one before opening another.`,
      retryAfter: STREAM_LIMIT_RETRY_AFTER_SECONDS,
    });
  }
  openStreamsByPrincipal.set(principal, held + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (openStreamsByPrincipal.get(principal) ?? 1) - 1;
    if (left > 0) openStreamsByPrincipal.set(principal, left);
    else openStreamsByPrincipal.delete(principal);
  };
}

/** A stream's credential, with the moment it stops authenticating on its own (`null`: never). */
type ExpiringCredential = StreamCredential & { expiresAt: Date | null };

/** Strip large user-content fields from SSE payloads for non-verbose consumers. */
function stripPayload(evt: RealtimeEvent): Record<string, unknown> {
  if (evt.event === "run_log") {
    const { data: _data, ...rest } = evt.data;
    return rest;
  }
  // `run_update` carries no user-content field (the trigger never emits
  // `result`); `run_metric` is bounded numerics + four ids; `connection_update`
  // is identifiers + flags — all pass through unmodified.
  return evt.data;
}

/**
 * Parse the optional `?channels=` subscription filter.
 *
 * Contract (deliberately fail-open). `undefined` means "no filter": the
 * stream carries every channel the caller may receive (`subscribedChannels`).
 *   • parameter absent            → `undefined`.
 *   • parameter present           → the intersection with the known channel
 *     names. Unknown tokens are ignored rather than rejected so adding a
 *     channel later can't 400 an older client that hardcoded a list.
 *   • nothing recognised          → `undefined` rather than an empty
 *     subscription. A typo must degrade to "too much data", never to a
 *     silently dead stream.
 */
function parseChannels(raw: string | undefined): ReadonlySet<RealtimeChannel> | undefined {
  if (raw === undefined) return undefined;
  const requested = new Set<RealtimeChannel>();
  for (const token of raw.split(",")) {
    const name = token.trim();
    const known = REALTIME_CHANNELS.find((c) => c === name);
    if (known) requested.add(known);
  }
  return requested.size > 0 ? requested : undefined;
}

interface SSEAuthResult {
  userId: string;
  orgId: string;
  /** Effective permissions in the streamed space; each channel and route asks it. */
  permissions: ReadonlySet<string>;
  /**
   * Gates debug-level `run_log` events only (services/realtime.ts). Read from
   * `runs:delete`: every run-channel reader holds a run read, which cannot discriminate.
   */
  canReadDebugLogs: boolean;
  /** `runs:read-all`: widens the run channels from the caller's runs to the space's (§3.4). */
  canReadEveryRun: boolean;
  spaceId: string;
  credential: ExpiringCredential;
}

/**
 * SSE routes skip the auth pipeline (`skipAuth` matches `/api/realtime/`), so
 * the PRINCIPAL's permission set in the streamed space is resolved here — not
 * the API key's ceiling, which the caller intersects afterwards. `null` when
 * the principal has no role in that space. `memberRow` is the persona's overlay
 * under a role preview, so it is passed in rather than loaded.
 *
 * The org half folds in `principalGrants` exactly as the HTTP pipeline does, so
 * the stream answers the same caller every other transport does.
 */
async function resolveSpaceGrants(
  c: Context<AppEnv>,
  orgId: string,
  realRole: OrgRole,
  space: SpaceContextRow,
  memberRow: SpaceMemberRow | null,
  callerId: string | null,
  personalDefault: PersonalSpaceDefaultColumns | null,
): Promise<ReadonlySet<string> | null> {
  const ref = resolveSpaceRole(
    personaFor(c, orgId)?.orgRole ?? realRole,
    space,
    memberRow,
    callerId,
    personalDefault,
  );
  if (!ref) return null;
  return effectiveInSpace(
    c,
    ref,
    orgHalfFor(c, orgId, realRole, await principalGrants(c, orgId)).orgPermissions,
  );
}

/**
 * Validate auth for SSE endpoints.
 *
 * Supports two auth methods:
 *  1. API key via `?token=apst_...` query param (EventSource can't send headers)
 *  2. Cookie session (existing behavior)
 *
 * Org context: `?orgId=` query param (cookie auth only — API key already resolves org).
 *
 * Both branches resolve permissions as the HTTP pipeline does (key: scopes ∩
 * creator's live authority in the key's space; session: org ∪ space), never
 * inherited admin, and return that set. What it opens is each route's call.
 *
 * ROLE PREVIEW arrives as `?view_as=` (same grammar and validation as
 * `X-View-As`): an `EventSource` cannot send a header, and the header guard
 * never runs for these pipeline-exempt routes.
 */
async function validateSSEAuth(c: Context<AppEnv>): Promise<SSEAuthResult | null> {
  const viewAsRaw = c.req.query(VIEW_AS_QUERY);
  refuseViewAsHeader(c);

  // 1. Try API key auth via ?token= query param
  const token = c.req.query("token");
  if (token?.startsWith(API_KEY_PREFIX)) {
    if (viewAsRaw !== undefined) {
      // Same refusal as the HTTP transport guard: a key has no session to narrow.
      throw new ApiError({
        status: 400,
        code: "view_as_unsupported",
        title: "View-As Not Supported",
        detail: `${VIEW_AS_QUERY} is only supported for a user session, not for api_key authentication.`,
        param: VIEW_AS_QUERY,
      });
    }
    const keyInfo = await validateApiKey(token);
    if (!keyInfo) return null;

    // `spaceId` comes off the `api_keys` row; `loadSpaceAccess` shape-checks it
    // and reads it with the creator's row in one statement (RBAC spec §4.4).
    const access = await loadSpaceAccess(keyInfo.spaceId, keyInfo.orgId, keyInfo.userId);
    if (!access) return null;

    // Creator's LIVE authority in the key's space (RBAC spec §7.1).
    const grants = await resolveSpaceGrants(
      c,
      keyInfo.orgId,
      keyInfo.creatorRole,
      access.space,
      access.member,
      // A key never reaches a personal space, not even its creator's: it is
      // pinned to one space and carries their authority, not their privacy
      // (RBAC spec §3.6). Passed as `null` rather than left to a context key
      // this pipeline-exempt route does not set.
      null,
      access.personalDefault,
    );
    if (!grants) {
      throw forbidden("The key's creator is not a member of the key's space");
    }
    // On the context too, so ceiling-capped reads below answer as on HTTP.
    const scopeCeiling = toScopeCeiling(keyInfo.scopes);
    c.set("scopeCeiling", scopeCeiling);
    const permissions = effectivePermissions({ orgPermissions: grants, scopeCeiling });

    return {
      userId: keyInfo.userId,
      orgId: keyInfo.orgId,
      // The ceilinged set, not `grants`: the key's scopes bound every channel.
      permissions,
      canReadDebugLogs: permissions.has("runs:delete"),
      canReadEveryRun: canReadEveryRun(permissions),
      spaceId: keyInfo.spaceId,
      credential: { kind: "api_key", id: keyInfo.keyId, expiresAt: keyInfo.expiresAt },
    };
  }

  // 2. Fallback: cookie session
  const session = await sseSession(c);
  if (!session) return null;
  const { user } = session;

  const orgId = c.req.query("orgId");
  if (!orgId) return null;

  const member = await getOrgMember(orgId, user.id);
  if (!member) return null;

  const spaceId = c.req.query("spaceId");
  if (!spaceId) return null;

  // Validate space belongs to org. A 404, not the `null` that becomes a 401
  // below: paired with the 404 the visibility split raises further down, a 401
  // here would tell the caller which `spc_` ids exist in the org — and the SPA
  // puts that id in the query string (RBAC spec §3.6). One statement with the
  // user's row (§4.4); none under a preview — any `viewAs` value yields a persona or throws.
  const access = await loadSpaceAccess(spaceId, orgId, viewAsRaw !== undefined ? null : user.id);
  if (!access) throw notFound(`Space '${spaceId}' not found in this organization`);
  const { space } = access;

  const role = member.role;
  const persona = await enterSessionOrg(c, user, orgId, role, viewAsRaw);

  // Same as `applySpacePermissions`: being in the org is not being in the space.
  const grants = await resolveSpaceGrants(
    c,
    orgId,
    role,
    space,
    persona ? personaSpaceMember(persona, space.id) : access.member,
    // The personal-space identity, not simply the session user: under a role
    // preview it is `null`, so the previewer's OWN personal space stops being
    // streamable through a persona that has none (RBAC spec §3.6). The context
    // keys it reads — `user`, `principalKind`, `viewAs` — are all set above.
    callerPersonalOwnerId(c, orgId),
    access.personalDefault,
  );
  if (!grants) {
    // Same 403 / 404 split as `applySpacePermissions`, not a 401 for an authenticated session.
    if (space.visibility === "private") {
      throw notFound(`Space '${space.id}' not found in this organization`);
    }
    throw new ApiError({
      status: 403,
      code: "not_a_space_member",
      title: "Not a Space Member",
      detail: `You are not a member of space '${space.id}'`,
    });
  }
  // A session has no ceiling, so its effective set IS `grants`.
  return {
    userId: user.id,
    orgId,
    permissions: grants,
    canReadDebugLogs: grants.has("runs:delete"),
    canReadEveryRun: canReadEveryRun(grants),
    spaceId,
    credential: session.credential,
  };
}

/**
 * The change feed answers to the dashboard's cookie session alone (platform realm). An API key
 * (`?token=` or a bearer) is refused with 401 rather than read: the feed follows a person across
 * the orgs they belong to, which no org-bound credential stands for. It resolves no org and no
 * space, so a role preview — which narrows a role in an org — has nothing to apply to and is
 * refused like on any credential that cannot carry it.
 */
async function validateChangeFeedAuth(
  c: Context<AppEnv>,
): Promise<{ user: SessionUser; credential: ExpiringCredential }> {
  refuseNonCookieCredential(c, "The change feed accepts the dashboard session cookie only");
  const viewAsParam =
    c.req.header(VIEW_AS_HEADER) !== undefined
      ? VIEW_AS_HEADER
      : c.req.query(VIEW_AS_QUERY) !== undefined
        ? VIEW_AS_QUERY
        : null;
  if (viewAsParam !== null) {
    throw new ApiError({
      status: 400,
      code: "view_as_unsupported",
      title: "View-As Not Supported",
      detail: "The change feed resolves no organization, so it takes no role preview.",
      param: viewAsParam,
    });
  }
  const session = await sseSession(c);
  if (!session) throw unauthorized("Invalid or missing session");
  return session;
}

/** Same refusal as `X-View-As` on the pipeline: never ignored, so a previewing client never gets real authority. */
function refuseViewAsHeader(c: Context<AppEnv>): void {
  if (c.req.header(VIEW_AS_HEADER) === undefined) return;
  throw new ApiError({
    status: 400,
    code: "invalid_view_as",
    title: "Invalid View-As Header",
    detail: `Server-Sent-Events routes take the role preview as the \`${VIEW_AS_QUERY}\` query parameter, not as a header.`,
    param: VIEW_AS_HEADER,
  });
}

/**
 * A cookie-only stream refuses, unread, an API key (`?token=` or a bearer) and the MCP endpoint's
 * internal dispatch, which re-enters with the caller's cookie but is not the person's browser.
 */
function refuseNonCookieCredential(c: Context<AppEnv>, detail: string): void {
  if (
    c.req.query("token") !== undefined ||
    c.req.header("Authorization") !== undefined ||
    isInternalDispatch(c.req.raw.headers)
  ) {
    throw unauthorized(detail);
  }
}

type SessionUser = { id: string; email: string; name: string };

/** The dashboard session behind an SSE request, platform realm; `null` without one. */
async function sseSession(
  c: Context<AppEnv>,
): Promise<{ user: SessionUser; credential: ExpiringCredential } | null> {
  const session = await getSessionForwardingCookies(c);
  if (!session?.user) return null;
  // This path skips the auth pipeline, so it asks `requirePlatformRealm`'s question itself.
  if ((await sessionRealmOf(session)) !== "platform") return null;
  return {
    user: {
      id: session.user.id,
      email: session.user.email ?? "",
      name: session.user.name ?? "",
    },
    credential: {
      kind: "session",
      id: session.session.id,
      expiresAt: new Date(session.session.expiresAt),
    },
  };
}

/** Write the org context the pipeline would (the shared permission readers take it), then validate `?view_as=`. */
async function enterSessionOrg(
  c: Context<AppEnv>,
  user: SessionUser,
  orgId: string,
  role: OrgRole,
  viewAsRaw: string | undefined,
): Promise<ViewAsPersona | undefined> {
  // Set before the persona is judged: `reportPermissionDenial` names the actor from the context.
  c.set("user", user);
  c.set("orgId", orgId);
  c.set("orgRole", role);
  // The denial audit names the transport; `callerPersonalOwnerId` reads the kind.
  c.set("authMethod", "session");
  c.set("principalKind", "user");
  const persona = await validateViewAs({
    raw: viewAsRaw,
    orgId,
    realOrgRole: role,
    onDenial: (required) => reportPermissionDenial(c, required),
  });
  // Set now so a refusal below also carries the marker (`errorHandler` stamps it).
  if (persona) c.set("viewAs", persona);
  return persona;
}

/**
 * The organization stream's grants: each space `GET /api/orgs/{orgId}/runs` reads
 * (`readableSpacesAcross`), judged as its own space stream would be (`subscribedChannels`).
 */
async function readOrgStreamGrants(
  c: Context<AppEnv>,
  orgId: string,
  userId: string,
  requested: ReadonlySet<RealtimeChannel> | undefined,
): Promise<OrgStreamGrants> {
  // A requested channel this stream never carries (`run_log`, …) is requested from nowhere.
  const wanted = new Set<RealtimeChannel>(
    ORG_STREAM_CHANNELS.filter((channel) => requested?.has(channel) ?? true),
  );
  const grants = await readableSpacesAcross(c, orgId, [
    ...RUNS_READ_PERMISSIONS,
    CHAT_READ_PERMISSION,
  ]);
  const runSpaces = new Map<string, { readAll: boolean }>();
  const channels = new Set<RealtimeChannel>();
  for (const grant of grants) {
    const inSpace = subscribedChannels(
      {
        scope: { orgId, spaceId: grant.spaceId },
        actor: { type: "user", id: userId },
        permissions: grant.permissions,
        ceilingAllows: (permission) => ceilingAllows(c, permission),
      },
      wanted,
    );
    for (const channel of inSpace) channels.add(channel);
    if (inSpace.has("run_update")) {
      runSpaces.set(grant.spaceId, { readAll: canReadEveryRun(grant.permissions) });
    }
  }
  return { runSpaces, channels };
}

/** The single-run and per-agent streams carry runs alone: no run read, no stream. */
function requireRunRead(validated: SSEAuthResult): void {
  if (!canReadRuns((p) => validated.permissions.has(p))) {
    throw forbidden(
      "Caller does not have the 'runs:read' or 'runs:read-all' permission in this space",
    );
  }
}

/** The SSE caller as the shared realtime gates see it (`services/realtime-access.ts`). */
function realtimeCaller(c: Context<AppEnv>, validated: SSEAuthResult): RealtimeCaller {
  return {
    scope: { orgId: validated.orgId, spaceId: validated.spaceId },
    actor: { type: "user", id: validated.userId },
    permissions: validated.permissions,
    ceilingAllows: (permission) => ceilingAllows(c, permission),
  };
}

/** The subscriber filter of a space-scoped stream (`/runs`, `/runs/:id`, `/agents/:packageId/runs`). */
interface SpaceStreamFilter {
  runId?: string;
  packageId?: string;
  orgId: string;
  spaceId: string;
  isAdmin: boolean;
  /** Caller's `runs:read-all` grant — see {@link SSEAuthResult.canReadEveryRun}. */
  readAll: boolean;
  /**
   * Actor identity carried into the subscriber so the
   * `connection_update` channel (and any future per-actor channel) can
   * fan out only the rows the caller owns. Set from the SSE auth
   * result — either `userId` (dashboard session or API key) or
   * `endUserId` (impersonation), never both.
   *
   * NOTE: these SSE routes do not support `Appstrate-User` impersonation
   * today — `validateSSEAuth` only ever resolves `userId` (the cookie
   * user or the API-key owner). The `endUserId` branch in the
   * `connection_update` filter (services/realtime.ts) is therefore
   * forward-looking: the channel is effectively dashboard-member-only,
   * and an end-user's connection rows (user_id NULL) reach no subscriber.
   */
  userId?: string;
  endUserId?: string;
  channels?: ReadonlySet<RealtimeChannel>;
}

/**
 * What a stream subscribes to: a space-scoped filter, the change feed of one user across the
 * orgs they belong to, read once the stream registered (`/changes`, services/realtime.ts
 * `ChangeSubscriber`), or one user's organization stream with the grants its route read.
 */
type StreamSubscription =
  | { kind: "space"; filter: SpaceStreamFilter }
  | { kind: "changes"; userId: string; loadOrgIds: () => Promise<Iterable<string>> }
  | { kind: "org"; orgId: string; userId: string; grants: OrgStreamGrants };

type StreamAuthorization = ReturnType<typeof beginStreamAuthorization>;

/**
 * A realtime route: its stream authorization begins before the handler's first read, so a
 * revocation committed while it reads ends the stream as soon as it opens. A handler that throws
 * before opening abandons it; once open, abandoning is a no-op.
 */
function streamRoute(
  handler: (c: Context<AppEnv>, auth: StreamAuthorization) => Promise<Response>,
): (c: Context<AppEnv>) => Promise<Response> {
  return async (c) => {
    const auth = beginStreamAuthorization();
    try {
      return await handler(c, auth);
    } finally {
      auth.abandon();
    }
  };
}

interface StreamOpening {
  subId: string;
  subscription: StreamSubscription;
  /** Whose grants and credential the stream carries: what ends it (services/realtime.ts). */
  identity: StreamIdentity;
  credentialExpiresAt: Date | null;
  verbose: boolean;
  onSubscribe?: (send: (evt: RealtimeEvent) => void) => void | Promise<void>;
}

/**
 * Open an SSE stream for a subscription, with verbose toggle and ping keep-alive. It ends when a
 * signal names its identity, when its credential expires, or when the client goes away; the
 * client reconnects after the `retry:` it was sent and is authorized again.
 */
function openRealtimeStream(c: Context<AppEnv>, auth: StreamAuthorization, opening: StreamOpening) {
  const { subId, subscription, identity, verbose, onSubscribe } = opening;
  const releaseSlot = acquireStreamSlot(
    identity.credential.kind === "api_key" ? `apikey:${identity.credential.id}` : identity.userId,
  );
  // Logged with every stream incident below.
  const logContext =
    subscription.kind === "space"
      ? { runId: subscription.filter.runId, packageId: subscription.filter.packageId }
      : { stream: subscription.kind };
  // Tell a reverse proxy not to buffer this response. nginx buffers by default
  // (`proxy_buffering on`), which holds an SSE stream until a buffer fills or
  // the response ends — turning a live feed into a batch delivered at the end.
  // The header is nginx's documented opt-out and is ignored elsewhere. The chat
  // stream already carries it because the AI SDK sets it on its own responses;
  // this surface set nothing, so it was the one SSE endpoint unprotected
  // against a buffering proxy. Costs nothing when no proxy is in front.
  c.header("X-Accel-Buffering", "no");
  // Same marker the HTTP pipeline stamps; here so all three streams carry it.
  if (c.get("viewAs")) c.header(VIEW_AS_ACTIVE_HEADER, "1");
  return streamSSE(c, async (stream) => {
    // Queue + signal so events written by PG NOTIFY callbacks are flushed
    // immediately via the stream's own async context (avoids Bun buffering).
    const pending: { event: string; data: string }[] = [];
    let wake: (() => void) | null = null;
    /** Set once nothing more is sent: dropped for being unable to keep up, or ended by an authorization change. */
    let ended = false;
    const end = () => {
      ended = true;
      pending.length = 0;
      wake?.();
    };

    // First, synchronously: a signal received while the route read its grants ends it at once.
    const close = () => {
      end();
      removeSubscriber(subId);
      logger.debug("SSE stream ended: its authorization may have changed", { subId });
    };
    if (!auth.open(subId, identity, close)) close();
    const expiry =
      opening.credentialExpiresAt === null
        ? undefined
        : setTimeout(
            close,
            Math.min(Math.max(0, opening.credentialExpiresAt.getTime() - Date.now()), MAX_TIMER_MS),
          );

    const send = (evt: RealtimeEvent) => {
      if (ended) return;
      // Backpressure policy — DROP THE SUBSCRIBER, don't grow the server.
      //
      // `pending` is filled synchronously from PG LISTEN callbacks and drained
      // by the stream's own async loop. A consumer that stops reading (dead
      // TCP peer, suspended tab, a client whose socket has a full send buffer)
      // stalls the drain while the producer keeps pushing, so an unbounded
      // queue turns one wedged client into unbounded API-process memory —
      // multiplied by every open stream.
      //
      // Trade-off, stated plainly: a dropped subscriber LOSES EVENTS. There is
      // no `Last-Event-ID` replay (see the resume note below), so the client's
      // reconnect lands on the live tail and the gap is permanent. That is
      // accepted deliberately: a client this far behind is already showing
      // stale state, the browser hooks reconnect automatically, and the
      // alternative (unbounded growth) degrades every other tenant on the
      // process. The cap is sized so only a genuinely stuck consumer trips it.
      if (pending.length >= MAX_PENDING_EVENTS) {
        end();
        removeSubscriber(subId);
        logger.warn("SSE subscriber dropped — outbound queue overflowed", {
          subId,
          cap: MAX_PENDING_EVENTS,
          ...logContext,
        });
        return;
      }
      const payload = verbose ? evt.data : stripPayload(evt);
      pending.push({ event: evt.event, data: JSON.stringify(payload) });
      wake?.();
    };

    if (subscription.kind === "space") {
      addSubscriber({ id: subId, filter: subscription.filter, send });
    }
    if (subscription.kind === "org") {
      addOrgSubscriber({
        id: subId,
        orgId: subscription.orgId,
        userId: subscription.userId,
        ...subscription.grants,
        send,
      });
    }
    // A change feed registers first and reads its memberships meanwhile; the stream's first
    // frame waits for the read (`membershipsLoaded`, below).
    const membershipsLoaded: Promise<void> | null =
      subscription.kind === "changes"
        ? addLoadingChangeSubscriber(
            { id: subId, userId: subscription.userId, send },
            subscription.loadOrgIds,
          )
        : null;
    stream.onAbort(() => {
      removeSubscriber(subId);
      wake?.();
    });
    // Belt-and-braces teardown for half-open connections. Hono only wires its
    // `c.req.raw.signal` listener on Bun < 1.2 (`isOldBunVersion` in
    // hono/helper/streaming/sse), so on current Bun the ONLY abort path is
    // `responseReadable.cancel()` — which covers a clean disconnect but not a
    // peer that vanished without a FIN. When the runtime does abort the
    // request signal we tear down immediately instead of waiting for the
    // write deadline below. `stream.abort()` is idempotent.
    c.req.raw.signal.addEventListener("abort", () => stream.abort(), { once: true });
    void Promise.resolve(onSubscribe?.(send)).catch((err: unknown) => {
      logger.warn("SSE initial snapshot failed", {
        subId,
        error: err instanceof Error ? err.message : String(err),
      });
    });

    // SSE event id, structured as `${subId}:${monotonic}` so it is
    // **globally unique across reconnects** even though the server keeps
    // no persisted log. Each new EventSource connection gets a fresh
    // `subId` (UUID-suffixed at the route level), so a client doing
    // `if (id === lastSeenId) skip` will never collide between streams.
    //
    // Resume semantics — what we DO and DO NOT do:
    //   • DO: emit a stable, per-frame id so browsers' built-in
    //     `Last-Event-ID` machinery can echo it on reconnect (browsers
    //     send the header automatically; the value lands in `c.req`).
    //   • DO: log the incoming `Last-Event-ID` for observability so a
    //     future server-side replay layer has a cheap-to-flip switch.
    //   • DO NOT: replay missed events. Realtime events live in PG
    //     NOTIFY land with no persisted log — a reconnect lands on the
    //     live tail, not on the gap. This is documented at the route
    //     level so SDK consumers know not to rely on resume.
    // HTML SSE spec: https://html.spec.whatwg.org/multipage/server-sent-events.html
    const lastEventIdHeader = c.req.header("Last-Event-ID");
    if (lastEventIdHeader !== undefined) {
      logger.debug(
        "SSE reconnect with Last-Event-ID — replay not implemented; resuming on live tail",
        { subId, lastEventIdHeader, ...logContext },
      );
    }
    let nextEventId = 0;
    const allocateId = (): string => `${subId}:${++nextEventId}`;

    /**
     * Write one frame with a deadline.
     *
     * Hono's `StreamingApi.write` swallows writer errors and never flips
     * `stream.aborted`, so a half-open peer surfaces here as a write that
     * simply never settles (the TransformStream stops being pulled once the
     * runtime's socket buffer fills). Racing a timer converts that silent
     * wedge into a normal teardown. Returns false when the deadline expired.
     */
    const writeFrame = async (msg: {
      event: string;
      data: string;
      id: string;
      retry?: number;
    }): Promise<boolean> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), WRITE_DEADLINE_MS);
      });
      try {
        return await Promise.race([stream.writeSSE(msg).then(() => true), deadline]);
      } finally {
        clearTimeout(timer);
      }
    };

    try {
      if (membershipsLoaded) {
        try {
          await membershipsLoaded;
        } catch (err) {
          logger.error("Change feed could not read the caller's memberships", {
            subId,
            error: err instanceof Error ? err.message : String(err),
          });
          stream.abort();
          return;
        }
      }
      // Immediate ping confirms the connection is alive, and tells the client how long to wait
      // before reconnecting once the stream ends.
      await writeFrame({
        event: "ping",
        data: "",
        id: allocateId(),
        // Jittered, so the streams one change ends (an `authz_change` naming every member, a
        // LISTEN reconnect) do not reconnect at once.
        retry:
          RECONNECT_RETRY_MS.min +
          Math.floor(Math.random() * (RECONNECT_RETRY_MS.max - RECONNECT_RETRY_MS.min)),
      });

      const PING_INTERVAL = 30_000;
      let lastWrite = Date.now();

      while (!stream.aborted && !ended) {
        // Drain any queued events
        while (pending.length > 0) {
          const msg = pending.shift()!;
          if (!(await writeFrame({ ...msg, id: allocateId() }))) {
            logger.warn("SSE write deadline exceeded — closing stalled stream", {
              subId,
              deadlineMs: WRITE_DEADLINE_MS,
            });
            stream.abort();
            return;
          }
          lastWrite = Date.now();
        }
        if (ended) break;

        // Wait for next event or ping timeout, whichever comes first
        const elapsed = Date.now() - lastWrite;
        const timeout = Math.max(0, PING_INTERVAL - elapsed);

        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, timeout);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        wake = null;

        // If no events were queued during the wait, send a keep-alive ping
        if (pending.length === 0 && !ended) {
          if (!(await writeFrame({ event: "ping", data: "", id: allocateId() }))) {
            logger.warn("SSE keep-alive deadline exceeded — closing stalled stream", {
              subId,
              deadlineMs: WRITE_DEADLINE_MS,
            });
            stream.abort();
            return;
          }
          lastWrite = Date.now();
        }
      }
    } finally {
      clearTimeout(expiry);
      releaseSlot();
      // Single guaranteed unsubscribe point. `onAbort` covers clean
      // disconnects, but the loop can also exit via the backpressure drop or
      // the write deadline — leaving the subscriber registered would keep the
      // fan-out pushing into a queue nobody drains. `removeSubscriber` is a
      // `Map.delete`, so calling it twice is harmless.
      removeSubscriber(subId);
    }
  });
}

/**
 * The run row behind a per-run stream's snapshot, read by
 * {@link sendInitialRunSnapshot} after the subscriber registers — the
 * invariant documented there. The visibility gate (`mayFollowRun`) reads the
 * row's actor before subscribing.
 */
async function loadRunForStream(runId: string, scope: { orgId: string; spaceId: string }) {
  const [row] = await db
    .select({
      id: runs.id,
      packageId: runs.packageId,
      status: runs.status,
      userId: runs.userId,
      endUserId: runs.endUserId,
      orgId: runs.orgId,
      spaceId: runs.spaceId,
      scheduleId: runs.scheduleId,
      error: runs.error,
      modelErrorCategory: runs.modelErrorCategory,
      modelErrorStatus: runs.modelErrorStatus,
      modelErrorMessage: runs.modelErrorMessage,
      startedAt: runs.startedAt,
      completedAt: runs.completedAt,
      duration: runs.duration,
    })
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.orgId, scope.orgId), eq(runs.spaceId, scope.spaceId)))
    .limit(1);
  return row ?? null;
}

/**
 * The stream's first frame. Deliberately read AFTER the subscriber is
 * registered — a row read before that could be superseded by an update the
 * subscriber was not yet there to hear, and the stream would sit on a status
 * that has already moved on.
 */
async function sendInitialRunSnapshot(
  runId: string,
  scope: { orgId: string; spaceId: string },
  send: (evt: RealtimeEvent) => void,
): Promise<void> {
  const row = await loadRunForStream(runId, scope);
  if (!row) return;
  send({
    event: "run_update",
    data: {
      operation: "UPDATE",
      id: row.id,
      packageId: row.packageId,
      status: row.status,
      userId: row.userId,
      endUserId: row.endUserId,
      orgId: row.orgId,
      spaceId: row.spaceId,
      scheduleId: row.scheduleId,
      error: row.error,
      modelError: row.modelErrorCategory
        ? {
            category: row.modelErrorCategory,
            status: row.modelErrorStatus,
            message: row.modelErrorMessage,
          }
        : null,
      startedAt: row.startedAt?.toISOString() ?? null,
      completedAt: row.completedAt?.toISOString() ?? null,
      duration: row.duration,
    },
  });
}

/** The identity a space stream answers for (`validateSSEAuth`). */
function spaceStreamIdentity(validated: SSEAuthResult): StreamIdentity {
  const { expiresAt: _expiresAt, ...credential } = validated.credential;
  return { userId: validated.userId, orgId: validated.orgId, credential };
}

export function createRealtimeRouter() {
  const router = new Hono<AppEnv>();

  // These streams are pipeline-exempt and mount no guard at all —
  // `validateSSEAuth` resolves the principal and its grants in the space from
  // inside the handler; each route asks them what it opens.

  // GET /api/realtime/runs/:id — stream run status + log changes
  router.get(
    "/runs/:id",
    streamRoute(async (c, auth) => {
      const validated = await validateSSEAuth(c);
      if (!validated) throw unauthorized("Invalid session or org");
      requireRunRead(validated);

      const runId = c.req.param("id")!;
      // Refuse the subscription instead of filtering every frame of it, with the
      // same 404 the HTTP run routes answer: a run the caller may not read must
      // be indistinguishable from one that does not exist, on this transport
      // too. A run id with no row is NOT refused — the SPA opens this stream the
      // moment it fires a launch, before the row is necessarily visible here —
      // and such a stream simply carries no snapshot.
      const caller = realtimeCaller(c, validated);
      if (!(await mayFollowRun(caller, runId))) throw notFound("Run not found");

      const scope = { orgId: validated.orgId, spaceId: validated.spaceId };
      return openRealtimeStream(c, auth, {
        subId: `run-${runId}-${crypto.randomUUID().slice(0, 8)}`,
        subscription: {
          kind: "space",
          filter: {
            runId,
            ...scope,
            isAdmin: validated.canReadDebugLogs,
            readAll: validated.canReadEveryRun,
            userId: validated.userId,
            channels: subscribedChannels(caller, parseChannels(c.req.query("channels"))),
          },
        },
        identity: spaceStreamIdentity(validated),
        credentialExpiresAt: validated.credential.expiresAt,
        verbose: c.req.query("verbose") === "true",
        onSubscribe: (send) => sendInitialRunSnapshot(runId, scope, send),
      });
    }),
  );

  // GET /api/realtime/agents/:packageId/runs — stream run changes for an agent
  router.get(
    "/agents/:packageId/runs",
    streamRoute(async (c, auth) => {
      const validated = await validateSSEAuth(c);
      if (!validated) throw unauthorized("Invalid session or org");
      requireRunRead(validated);

      const packageId = c.req.param("packageId")!;
      return openRealtimeStream(c, auth, {
        subId: `agent-${packageId}-${crypto.randomUUID().slice(0, 8)}`,
        subscription: {
          kind: "space",
          filter: {
            packageId,
            orgId: validated.orgId,
            spaceId: validated.spaceId,
            isAdmin: validated.canReadDebugLogs,
            readAll: validated.canReadEveryRun,
            userId: validated.userId,
            channels: subscribedChannels(
              realtimeCaller(c, validated),
              parseChannels(c.req.query("channels")),
            ),
          },
        },
        identity: spaceStreamIdentity(validated),
        credentialExpiresAt: validated.credential.expiresAt,
        verbose: c.req.query("verbose") === "true",
      });
    }),
  );

  // GET /api/realtime/runs — the space stream: every channel of one space the caller may receive
  router.get(
    "/runs",
    streamRoute(async (c, auth) => {
      const validated = await validateSSEAuth(c);
      if (!validated) throw unauthorized("Invalid session or org");

      // A multiplex, not a run stream: refused only when no requested channel is left.
      const channels = subscribedChannels(
        realtimeCaller(c, validated),
        parseChannels(c.req.query("channels")),
      );
      if (channels.size === 0) {
        throw forbidden("Caller may receive none of the requested channels in this space");
      }

      return openRealtimeStream(c, auth, {
        subId: `all-run-${crypto.randomUUID().slice(0, 8)}`,
        subscription: {
          kind: "space",
          filter: {
            orgId: validated.orgId,
            spaceId: validated.spaceId,
            isAdmin: validated.canReadDebugLogs,
            readAll: validated.canReadEveryRun,
            userId: validated.userId,
            channels,
          },
        },
        identity: spaceStreamIdentity(validated),
        credentialExpiresAt: validated.credential.expiresAt,
        verbose: c.req.query("verbose") === "true",
      });
    }),
  );

  // GET /api/realtime/changes — the caller's change feed: `resource_change` hints for the orgs
  // they belong to, and `request_done` after each of their own mutating requests.
  router.get(
    "/changes",
    streamRoute(async (c, auth) => {
      const { user, credential } = await validateChangeFeedAuth(c);
      const { expiresAt, ...streamCredential } = credential;
      return openRealtimeStream(c, auth, {
        subId: `changes-${crypto.randomUUID()}`,
        subscription: {
          kind: "changes",
          userId: user.id,
          loadOrgIds: async () => (await getUserOrganizations(user.id)).map((org) => org.id),
        },
        // `orgId: null`: memberships are followed live, no grant is read.
        identity: { userId: user.id, orgId: null, credential: streamCredential },
        credentialExpiresAt: expiresAt,
        verbose: false,
      });
    }),
  );

  return router;
}

/**
 * `GET /api/orgs/{orgId}/realtime`, mounted under `/api/orgs`: the organization stream, the
 * `run_update` and `chat_session_update` frames of every space of one org the caller reads, each
 * judged by its own space's grant. Session cookie only. Pipeline-exempt like the other streams
 * (`skipAuth`): the org path middleware reads the membership before any handler could start the
 * stream's authorization, so a grant change committed in between would be lost.
 */
export function createOrgRealtimeRouter() {
  const router = new Hono<AppEnv>();
  router.get(
    "/:orgId/realtime",
    streamRoute(async (c, auth) => {
      refuseNonCookieCredential(
        c,
        "The organization stream accepts the dashboard session cookie only",
      );
      refuseViewAsHeader(c);
      const session = await sseSession(c);
      if (!session) throw unauthorized("Invalid or missing session");
      const { user } = session;
      const orgId = c.req.param("orgId")!;

      const member = await getOrgMember(orgId, user.id);
      // The answer of the HTTP pipeline to a non-member (`requireOrgPathMembership`).
      if (!member) throw forbidden("Not a member of this organization");
      await enterSessionOrg(c, user, orgId, member.role, c.req.query(VIEW_AS_QUERY));
      // The org half the pipeline writes (`orgPathContext`), read by `effectiveInSpace`.
      c.set(
        "orgPermissions",
        orgHalfFor(c, orgId, member.role, await principalGrants(c, orgId)).orgPermissions,
      );
      const grants = await readOrgStreamGrants(
        c,
        orgId,
        user.id,
        parseChannels(c.req.query("channels")),
      );
      if (grants.channels.size === 0) {
        throw forbidden("Caller may receive none of the requested channels in this organization");
      }
      const { expiresAt, ...credential } = session.credential;
      return openRealtimeStream(c, auth, {
        subId: `org-${crypto.randomUUID()}`,
        subscription: { kind: "org", orgId, userId: user.id, grants },
        identity: { userId: user.id, orgId, credential },
        credentialExpiresAt: expiresAt,
        verbose: false,
      });
    }),
  );
  return router;
}
