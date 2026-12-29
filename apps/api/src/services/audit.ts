// SPDX-License-Identifier: Apache-2.0

/**
 * Audit trail — durable record of state-changing operations.
 *
 * Best-effort by design: a failed insert is logged and swallowed so the
 * caller's mutation never depends on audit health. The trade-off is that
 * an audit row is not a guarantee of state change (the mutation could
 * have committed and the insert could have lost), but a state change is
 * never blocked by audit logging.
 *
 * Callers pass a typed `RecordAuditInput`. Most fields are optional so
 * the helper can be added to existing routes without restructuring
 * argument plumbing.
 */

import { createInFlightRegistry } from "../lib/in-flight.ts";
import type { Context } from "hono";
import type { AuditPayload } from "@appstrate/core/module";
import { db } from "@appstrate/db/client";
import { toPgSafe } from "@appstrate/db/pg-safe";
import { auditEvents } from "@appstrate/db/schema";
import { logger } from "../lib/logger.ts";
import type { AppEnv } from "../types/index.ts";
import { getErrorMessage } from "@appstrate/core/errors";
import { getOAuthClientId } from "../lib/actor.ts";
import { getClientIpFromRequest } from "../lib/client-ip.ts";
import { viewAsAudit } from "../lib/view-as.ts";

type AuditActorType = "user" | "end_user" | "api_key" | "system" | (string & {});

interface RecordAuditInput {
  orgId: string;
  spaceId?: string | null;
  actorType: AuditActorType;
  actorId?: string | null;
  /** Verb scoped by resource — `connection.created`, `api_key.revoked`, … */
  action: string;
  resourceType: string;
  resourceId?: string | null;
  before?: AuditPayload | null;
  after?: AuditPayload | null;
  ip?: string | null;
  userAgent?: string | null;
  requestId?: string | null;
}

export type ContextAuditInput = Omit<
  RecordAuditInput,
  "orgId" | "spaceId" | "actorType" | "actorId" | "ip" | "userAgent" | "requestId"
>;

/** Rows per insert: 12 binds each stays far below Postgres's 65,535 parameters. */
const AUDIT_INSERT_CHUNK = 1000;

/** Record one event, or several in as few inserts as the parameter limit allows. */
export async function recordAudit(events: RecordAuditInput | RecordAuditInput[]): Promise<void> {
  const inputs = Array.isArray(events) ? events : [events];
  if (inputs.length === 0) return;
  try {
    for (let start = 0; start < inputs.length; start += AUDIT_INSERT_CHUNK) {
      await insertAuditRows(inputs.slice(start, start + AUDIT_INSERT_CHUNK));
    }
  } catch (err) {
    logger.error("recordAudit failed (state change is unaffected)", {
      action: inputs[0]!.action,
      resourceType: inputs[0]!.resourceType,
      resourceId: inputs[0]!.resourceId,
      count: inputs.length,
      error: getErrorMessage(err),
    });
  }
}

async function insertAuditRows(inputs: RecordAuditInput[]): Promise<void> {
  // The values recorded are not all a request body's, which `readJsonBody` checks.
  await db.insert(auditEvents).values(
    toPgSafe(inputs).map((input) => ({
      orgId: input.orgId,
      spaceId: input.spaceId ?? null,
      actorType: input.actorType,
      actorId: input.actorId ?? null,
      action: input.action,
      resourceType: input.resourceType,
      resourceId: input.resourceId ?? null,
      before: input.before ?? null,
      after: input.after ?? null,
      ip: input.ip ?? null,
      userAgent: input.userAgent ?? null,
      requestId: input.requestId ?? null,
    })),
  );
}

/**
 * The `before`/`after` of an update: each field whose value changed, `null`
 * standing for absent. An `after` of `undefined` is a field the write did not
 * touch. `null` when nothing changed — the caller records no event.
 */
export function auditDiff(
  fields: Record<string, readonly [before: unknown, after: unknown]>,
): { before: AuditPayload; after: AuditPayload } | null {
  const before: AuditPayload = {};
  const after: AuditPayload = {};
  for (const [key, [from, to]] of Object.entries(fields)) {
    if (to === undefined || Bun.deepEquals(from ?? null, to ?? null)) continue;
    before[key] = from ?? null;
    after[key] = to ?? null;
  }
  return Object.keys(after).length > 0 ? { before, after } : null;
}

/**
 * In-flight audit inserts and other work a response does not wait for (tool-review notifications,
 * a remote catalog's listing left running for the next request, a conversation told what it is owed).
 * A caller that must not wait for the insert on its response path (the MCP router, through which
 * every chat tool call goes) hands the promise to `trackAudit` instead of awaiting it; graceful
 * shutdown then `drainAudits` so a process recycle still flushes the trail.
 */
const inFlightAudits = createInFlightRegistry();

/**
 * Register an audit insert as in flight until it settles. Returns the same
 * promise so a caller can still await it when it wants to.
 */
export function trackAudit<T>(promise: Promise<T>): Promise<T> {
  return inFlightAudits.track(promise);
}

/** Number of audit inserts registered and not yet settled. */
export function pendingAuditCount(): number {
  return inFlightAudits.size();
}

/**
 * Await every tracked audit insert, capped at `timeoutMs` — see
 * {@link createInFlightRegistry}. The caller (the shutdown handler) decides
 * what to log.
 */
export function drainAudits(timeoutMs: number): Promise<{ pending: number; drained: boolean }> {
  return inFlightAudits.drain(timeoutMs);
}

/**
 * Convenience wrapper: derive `actorType`, `actorId`, `ip`, `userAgent`,
 * `requestId`, and `spaceId` from the Hono context. Routes still
 * pass the audit-specific fields (`action`, `resourceType`, …).
 *
 * Org routes run without org-context middleware (the orgId comes from URL
 * params or is freshly created), so they pass `orgIdOverride` to supply the
 * orgId explicitly instead of reading it from context. The end_user /
 * spaceId derivation is a safe superset for org routes (both are unset
 * there).
 *
 * A route acting on a resource in another space re-enters that space before it
 * writes, so the space read here is already the resource's. A module route
 * enters through `enterSpaceContext`, which sets `space` but leaves `spaceId`
 * (the credential's) alone — hence `space` first. `spaceIdOverride` is for an
 * event about a space the request never entered (a connection shared into it),
 * or null when the event belongs to the organization.
 *
 * The actor is who authenticated. Whom they stood for goes into `after`: the
 * persona of a role preview as `viewAs`, the end-user an API key acts for
 * (`Appstrate-User`) as `endUserId`. So does the OAuth client that acted for
 * them, as `oauthClientId`.
 */
export async function recordAuditFromContext(
  c: Context<AppEnv>,
  input: ContextAuditInput & { orgIdOverride?: string; spaceIdOverride?: string | null },
): Promise<void> {
  const { orgIdOverride, ...auditInput } = input;
  await recordAuditsFromContext(c, [auditInput], { orgIdOverride });
}

/**
 * {@link recordAuditFromContext} for several events of one request, in one insert. An input's own
 * `spaceIdOverride` wins over the request's space.
 */
export async function recordAuditsFromContext(
  c: Context<AppEnv>,
  inputs: (ContextAuditInput & { spaceIdOverride?: string | null })[],
  overrides: { orgIdOverride?: string } = {},
): Promise<void> {
  const orgId = overrides.orgIdOverride ?? c.get("orgId");
  if (!orgId || inputs.length === 0) return;

  const user = c.get("user");
  const apiKeyId = c.get("apiKeyId");
  const endUser = c.get("endUser");

  let actorType: AuditActorType = "system";
  let actorId: string | null = null;
  let stoodFor: AuditPayload | null = null;
  if (apiKeyId) {
    actorType = "api_key";
    actorId = apiKeyId;
    if (endUser) stoodFor = { endUserId: endUser.id };
  } else if (endUser) {
    actorType = "end_user";
    actorId = endUser.id;
  } else if (user) {
    actorType = "user";
    actorId = user.id;
  }

  const persona = c.get("viewAs");
  if (persona) stoodFor = { viewAs: viewAsAudit(persona) };
  const oauthClientId = getOAuthClientId(c);
  if (oauthClientId) stoodFor = { ...stoodFor, oauthClientId };
  const requestSpaceId = c.get("space")?.id ?? c.get("spaceId") ?? null;
  const meta = requestAuditMeta(c);
  await recordAudit(
    inputs.map(({ spaceIdOverride, ...input }) => ({
      ...input,
      ...(stoodFor ? { after: { ...input.after, ...stoodFor } } : {}),
      orgId,
      spaceId: spaceIdOverride === undefined ? requestSpaceId : spaceIdOverride,
      actorType,
      actorId,
      ...meta,
    })),
  );
}

/** For session-less doors (OAuth callback, hosted connect): the caller names the principal. */
export async function recordAuditAs(
  c: Context<AppEnv>,
  principal: { orgId: string; spaceId: string | null; actorType: AuditActorType; actorId: string },
  input: ContextAuditInput,
): Promise<void> {
  await recordAudit({ ...input, ...principal, ...requestAuditMeta(c) });
}

function requestAuditMeta(c: Context<AppEnv>) {
  return {
    ip: getClientIpFromRequest(c.req.raw),
    userAgent: c.req.header("user-agent") ?? null,
    requestId: c.get("requestId") ?? null,
  };
}

/** A whole-access change of a subject (a package, an OAuth client, a connection). */
interface ReachChange {
  prefix: string;
  resourceType: string;
  resourceId: string;
  /** The subject's organization when the request names none (the account surface). */
  orgId?: string;
  homeSpaceId: string | null;
  before: AuditPayload;
  after: AuditPayload;
  left: readonly string[];
  /** Spaces left that `<prefix>.access_changed` does not name (a personal home an OAuth client left, RBAC §3.6); each still gets its `space_left`. */
  unnamedLeft?: readonly string[];
  entered: readonly string[];
  disabledScheduleIds: readonly string[];
}

/**
 * Both ends of a whole-access change: `<prefix>.access_changed` in the subject's home (the
 * organization when it has none), and `<prefix>.space_entered` / `<prefix>.space_left` in each space
 * it entered or left.
 */
function reachChangeEvents(
  change: ReachChange,
): (ContextAuditInput & { spaceIdOverride: string | null })[] {
  const { prefix, resourceType, resourceId, left, entered, disabledScheduleIds } = change;
  const unnamedLeft = change.unnamedLeft ?? [];
  const inSpace = (suffix: string, spaceId: string) => ({
    action: `${prefix}.${suffix}`,
    resourceType,
    resourceId,
    after: { spaceId },
    spaceIdOverride: spaceId,
  });
  return [
    {
      action: `${prefix}.access_changed`,
      resourceType,
      resourceId,
      before: change.before,
      after: {
        ...change.after,
        leftSpaceIds: [...left],
        enteredSpaceIds: [...entered],
        ...(unnamedLeft.length > 0 ? { personalSpacesLeft: unnamedLeft.length } : {}),
        ...(disabledScheduleIds.length > 0
          ? { disabledScheduleIds: [...disabledScheduleIds] }
          : {}),
      },
      spaceIdOverride: change.homeSpaceId,
    },
    ...entered.map((spaceId) => inSpace("space_entered", spaceId)),
    ...[...left, ...unnamedLeft].map((spaceId) => inSpace("space_left", spaceId)),
  ];
}

/** {@link reachChangeEvents} of a request (`PUT …/access` of a package, an OAuth client, a connection), in one insert. */
export async function recordReachChange(c: Context<AppEnv>, change: ReachChange): Promise<void> {
  await recordAuditsFromContext(c, reachChangeEvents(change), { orgIdOverride: change.orgId });
}

/** {@link reachChangeEvents} of a change the platform made by itself, in one insert. */
export async function recordSystemReachChange(
  change: ReachChange & { orgId: string },
): Promise<void> {
  await recordAudit(
    reachChangeEvents(change).map(({ spaceIdOverride, ...event }) => ({
      ...event,
      orgId: change.orgId,
      spaceId: spaceIdOverride,
      actorType: "system",
    })),
  );
}
