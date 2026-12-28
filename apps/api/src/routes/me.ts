// SPDX-License-Identifier: Apache-2.0

/**
 * User-scoped identity routes (`/api/me/*`).
 *
 * `/api/orgs` is dashboard-only (cookie session) and refuses every other auth
 * method via the implicit `requireOrgContext` chicken-and-egg: a non-dashboard
 * caller (SPA over OAuth, CLI, module over Bearer JWT) can't list its orgs
 * because listing orgs is what tells it which `X-Org-Id` to set in the first
 * place.
 *
 * The `/api/me/*` namespace solves that — these routes:
 *   - skip `requireOrgContext` so the caller doesn't need `X-Org-Id` upfront
 *     (`/api/me/orgs` is the prerequisite to setting it; org-scoped reads
 *     use the org already pinned by the strategy or `X-Org-Id`; the pin and
 *     context routes below opt back into space context via `requireSpaceContext`),
 *   - accept every auth method that represents a single user (cookie session,
 *     API key, OAuth2 instance/dashboard/end-user JWTs), `/invitations` apart,
 *   - return only the data the caller is entitled to (API key sees its
 *     bound org, OIDC end-user sees their space's owning org,
 *     dashboard user sees every org they're a member of); write/delete
 *     routes additionally enforce per-row owner (`userId`/`endUserId`)
 *     scoping in the service layer, not org membership. Being authorized by
 *     ownership rather than a role grant, the connection and pin routes are
 *     capped by a delegated credential's scope ceiling (`requireCeiling`).
 *
 * Surface (each an explicitly named route — this namespace is NOT a
 * catch-all user-profile endpoint; adding a capability means adding a
 * named route here):
 *   - GET    /orgs                      — orgs the caller belongs to
 *   - GET    /invitations               — pending invitations addressed to the caller's verified email (dashboard session only)
 *   - POST   /invitations/:id/accept — join through one of them (dashboard session only)
 *   - POST   /invitations/:id/decline — turn one of them down (dashboard session only)
 *   - GET    /connections               — the caller's integration connections
 *   - PATCH  /connections/:connectionId — rename it
 *   - PUT    /connections/:connectionId/access — replace its whole access (all team spaces, spaces one by one)
 *   - GET    /connections/:connectionId/audience — who it reaches, for its owner
 *   - PUT    /connections/:connectionId/shares/:spaceId — share it into a space
 *   - DELETE /connections/:connectionId/shares/:spaceId — withdraw it from a space
 *   - DELETE /connections/:connectionId — destructive global credential delete
 *   - GET    /connections/:connectionId/delete-impact — the caller's pins/schedules it rewrites
 *   - GET    /connections/:connectionId/calls — the credential proxy's calls made with it
 *   - GET    /integration-pins          — member-self pins for an agent
 *   - PUT    /integration-pins/:agentPackageId/integrations/:integrationPackageId — upsert a member-self pin
 *   - DELETE /integration-pins/:agentPackageId/integrations/:integrationPackageId — clear it
 *   - GET    /context                   — the caller's working context (get_me)
 */

import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import type { AppEnv } from "../types/index.ts";
import { getOrgById, getUserOrganizations } from "../services/organizations.ts";
import {
  declineInvitation,
  getInvitationForInvitee,
  listPendingInvitationsForUser,
} from "../services/invitations.ts";
import { joinOrganizationWithInvitation } from "../services/invitation-accept.ts";
import { recordAudit } from "../services/audit.ts";
import { getClientIpFromRequest } from "../lib/client-ip.ts";
import { db } from "@appstrate/db/client";
import { integrationConnections } from "@appstrate/db/schema";
import { and, eq } from "drizzle-orm";
import {
  listMeConnections,
  getConnectionDeleteImpact,
  noConnectionDeleteImpact,
} from "../services/me-connections.ts";
import { meConnectionAuthorityFilter } from "../services/connection-reach.ts";
import { actorFilter, getActor } from "../lib/actor.ts";
import { connectionPrincipal } from "../lib/connection-principal.ts";
import { listCallerOrganizations } from "../lib/principal-permissions.ts";
import { callerOrgRole, resolveListingViewAs } from "../lib/view-as.ts";
import { callerPermissions } from "../lib/permissions.ts";
import { optionalSpaceContext, requireSpaceContext } from "../middleware/space-context.ts";
import { requireCeiling } from "../middleware/require-permission.ts";
import { rateLimit } from "../middleware/rate-limit.ts";
import { requireDashboardSession } from "../middleware/require-dashboard-session.ts";
import { getSpaceScope } from "../lib/scope.ts";
import {
  upsertMemberPin,
  deletePin,
  listMemberPinsForAgent,
  pinAudit,
  pinAuditResourceId,
} from "../services/integration-pins-service.ts";
import { reachAccessSchema } from "../lib/reach-axes.ts";
import {
  deleteOwnConnection,
  getIntegrationConnectionCredentialFields,
  listUsableIntegrationsForActor,
} from "../services/integration-connections.ts";
import {
  applyConnectionRename,
  applyConnectionAccess,
  applyConnectionShare,
  applyConnectionUnshare,
  connectionCaller,
  readConnectionId,
  readShareSpaceId,
  updateConnectionSchema,
  type ConnectionEdit,
} from "./integrations.ts";
import { serveOwnConnectionCalls } from "./connection-calls-handler.ts";
import { handoffStepsFor } from "../services/connect/provisioning.ts";
import { removeScheduleJobs } from "../services/scheduler.ts";
import { connectionIdSetSchema } from "../lib/connection-set.ts";
import { logger } from "../lib/logger.ts";
import {
  listActiveAgentHints,
  listActiveSkills,
  listUnconnectedIntegrations,
} from "../services/space-packages.ts";
import { callerBlockLifts, homeWireForCaller, packageAccessSpaces } from "../lib/package-access.ts";
import { listRecentForActor } from "../services/state/runs.ts";
import { VIEW_AS_HEADER, canReadRuns } from "@appstrate/core/permissions";
import { getEndUser } from "../services/end-users.ts";
import { recordAuditFromContext } from "../services/audit.ts";
import { forbidden, unauthorized } from "../lib/errors.ts";
import { readJsonBody } from "@appstrate/core/request-body";
import { listResponse, parseStrictQuery } from "@appstrate/core/list-query";
import { connectionAudience } from "../services/connection-audience.ts";
import { agentWriter } from "../services/assistant/lock.ts";
import { unofferedAssistant } from "../services/assistant/launch.ts";

const router = new Hono<AppEnv>();

/**
 * GET /api/me/orgs — list orgs the authenticated caller belongs to.
 *
 * - Cookie session / OIDC dashboard JWT: every org the BA user is a member of
 * - API key: the single org the key is bound to (DB-level filter — a
 *   compromised key cannot enumerate every org the creator belongs to)
 * - MCP token: the single org its audience binds it to, for the same reason
 *   (`listCallerOrganizations`)
 * - OIDC end-user JWT: the single org owning the impersonated end-user's
 *   space (end-users are not org members; the org is derived from
 *   `endUser.spaceId`)
 *
 * Skips `requireOrgContext` (no `X-Org-Id` required — listing orgs is the
 * prerequisite to setting it). Authentication itself is enforced by the
 * shared auth pipeline before this handler runs.
 */
router.get("/orgs", async (c) => {
  const endUser = c.get("endUser");
  if (endUser) {
    // End-users are not in `organization_members` — the OIDC strategy already
    // pinned their space's owning org on `c.set("orgId", ...)`. Reuse
    // that single id and return a one-element list so the SPA org picker
    // has a stable shape across auth methods.
    const orgId = c.get("orgId");
    if (!orgId) return c.json(listResponse([]));
    const org = await getOrgById(orgId);
    if (!org) return c.json(listResponse([]));
    return c.json(
      listResponse([
        {
          id: org.id,
          name: org.name,
          slug: org.slug,
          icon: org.icon,
          color: org.color,
          // End-users have no org role — surface a stable string instead
          // of `undefined` so the consumer doesn't have to special-case it.
          role: "end_user" as const,
          createdAt: org.createdAt,
        },
      ]),
    );
  }

  const orgs = await listCallerOrganizations(c);
  return c.json(listResponse(orgs.map(({ deleting_at: _deletingAt, ...org }) => org)));
});

/**
 * GET /api/me/invitations — the pending invitations addressed to the caller's
 * verified email. Skips `requireOrgContext`: the list belongs to the account and
 * crosses organizations. Each item is addressed by its `id`; the joining token
 * lives only in the e-mailed link. Answering is a person's click: only the
 * dashboard's own session is served.
 */
router.get("/invitations", requireDashboardSession, async (c) => {
  const invitations = await listPendingInvitationsForUser(c.get("user").id);
  return c.json(
    listResponse(
      invitations.map(({ inviterName, ...invitation }) => ({
        ...invitation,
        inviter_name: inviterName,
      })),
    ),
  );
});

/**
 * POST /api/me/invitations/:id/accept — the invitee joins through one of those invitations. The
 * listing's door and rule (`getInvitationForInvitee`): the caller's account holds the invited
 * address, verified. Same join as the e-mailed link's accept (`joinOrganizationWithInvitation`).
 */
router.post("/invitations/:id/accept", requireDashboardSession, async (c) => {
  const user = c.get("user");
  const invitation = await getInvitationForInvitee(c.req.param("id")!, user.id);
  return c.json(await joinOrganizationWithInvitation(invitation, user.id, c.req.raw));
});

/**
 * POST /api/me/invitations/:id/decline — the invitee turns one of those invitations down.
 * The listing's door and rule (`declineInvitation`): answering an invitation is a person's
 * click. No org context either: the caller is a member of the inviting organization by no
 * means, so the audit row names it from the invitation, as the accept does.
 */
router.post("/invitations/:id/decline", requireDashboardSession, async (c) => {
  const user = c.get("user");
  const invitation = await declineInvitation(c.req.param("id")!, user.id);
  await recordAudit({
    orgId: invitation.orgId,
    actorType: "user",
    actorId: user.id,
    action: "org.invitation_declined",
    resourceType: "invitation",
    resourceId: invitation.id,
    after: { email: invitation.email, role: invitation.role },
    ip: getClientIpFromRequest(c.req.raw),
    userAgent: c.req.header("user-agent") ?? null,
  });
  return c.body(null, 204);
});

/**
 * GET /api/me/connections — unified user-scope connection list.
 *
 * For interactive user credentials (cookie session, OAuth dashboard/instance
 * JWT): every integration connection the caller owns across all orgs/spaces
 * they're a member of — the connection list belongs to the user, not to any
 * org/space, so org context is skipped entirely.
 *
 * For every other kind: hard-scoped to its binding — its org, and its space
 * when it pins one. Such a credential authenticates as its issuer, but its
 * bearer must not be able to enumerate the issuer's connections elsewhere
 * (see {@link connectionPrincipal}). Source-grouped (one group per
 * package) in both cases.
 */
router.get("/connections", requireCeiling("integrations", "read"), async (c) => {
  if (c.req.header(VIEW_AS_HEADER) !== undefined)
    await resolveListingViewAs(c, await getUserOrganizations(c.get("user").id));
  const groups = await listMeConnections(connectionCaller(c, null));
  return c.json(listResponse(groups));
});

/**
 * `GET /api/me/connections/:connectionId/delete-impact` — the caller's own member pins and
 * schedules the delete would rewrite, and how many schedules of other actors it disables. Empty
 * for a non-UUID, unknown or not-owned id, or a connection outside a bound credential's org (and
 * space); a pinned connection is listed (its delete is a 409).
 */
router.get(
  "/connections/:connectionId/delete-impact",
  requireCeiling("integrations", "read"),
  async (c) => {
    const connectionId = c.req.param("connectionId")!;
    if (!z.uuid().safeParse(connectionId).success) return c.json(noConnectionDeleteImpact());
    return c.json(
      await getConnectionDeleteImpact(connectionPrincipal(c), connectionId.toLowerCase()),
    );
  },
);

/**
 * `GET /api/me/connections/:connectionId/calls` — the credential proxy's journal for a connection
 * the caller owns: every call made with it, whoever made it. 404 for a non-UUID, unknown or
 * not-owned id, or a connection outside a bound credential's org (and space).
 */
router.get(
  "/connections/:connectionId/calls",
  rateLimit(60),
  requireCeiling("integrations", "read"),
  serveOwnConnectionCalls,
);

/**
 * `/api/me/integration-pins` — member-self pin CRUD.
 *
 * When an agent has >1 candidate connection on a declared integration, the member's pick is
 * stored here and read by the resolver on every run (the member pin, below the launch override).
 *
 * Member-only (no end-user surface — end-users are addressed via API key
 * impersonation and the calling member controls the choice via run
 * overrides). All routes require `X-Space-Id`; the pin is scoped
 * to (member, space, agent, integration).
 *
 * Admin pins live under `/api/integrations/:packageId/pins/...` and use
 * a different validation rule (the connection must be shared into the space);
 * the two sets coexist in the same table, discriminated by `user_id`.
 */
export const upsertMemberPinSchema = z
  .object({
    connection_ids: connectionIdSetSchema,
  })
  .strict();

/** Two `@scope/name` ids need a static segment between them: the trie router cannot split them. */
const MEMBER_PIN_ROUTE =
  "/integration-pins/:agentPackageId{@[^/]+/[^/]+}/integrations/:integrationPackageId{@[^/]+/[^/]+}";

/**
 * The member a pin write acts for. An end-user holds a valid credential but no
 * member-pin surface, so the refusal is 403 — a 401 would tell its SDK the key is dead.
 */
function memberPinOwner(c: Context<AppEnv>, verb: string): string {
  if (c.get("endUser")) throw forbidden(`End-user cannot ${verb} a member-scope pin`);
  const user = c.get("user");
  if (!user) throw unauthorized("Authentication required");
  return user.id;
}

const integrationPinsQuerySchema = z.strictObject({ agent_package_id: z.string().optional() });

router.get(
  "/integration-pins",
  requireCeiling("integrations", "read"),
  requireSpaceContext(),
  async (c) => {
    const user = c.get("user");
    if (!user) throw unauthorized("Authentication required");
    if (c.get("endUser")) {
      // End-users have no member-pin surface — return an empty list rather
      // than 403 so the picker can render without special-casing the actor.
      return c.json(listResponse([]));
    }
    const { agent_package_id: agentPackageId } = parseStrictQuery(c, integrationPinsQuerySchema);
    // Omitted = an empty list, not a 400: the picker renders before it has an agent.
    if (!agentPackageId) return c.json(listResponse([]));
    const scope = getSpaceScope(c);
    const pins = await listMemberPinsForAgent(scope, agentPackageId, user.id);
    return c.json(listResponse(pins));
  },
);

router.put(
  MEMBER_PIN_ROUTE,
  requireCeiling("integrations", "connect"),
  requireSpaceContext(),
  async (c) => {
    const userId = memberPinOwner(c, "set");
    const agentPackageId = c.req.param("agentPackageId")!;
    const integrationPackageId = c.req.param("integrationPackageId")!;
    const scope = getSpaceScope(c);
    const input = await readJsonBody(c, upsertMemberPinSchema);
    const { previous, pin } = await upsertMemberPin(agentWriter(c), scope, {
      agentPackageId,
      integrationId: integrationPackageId,
      connectionIds: input.connection_ids,
      userId,
    });
    await recordAuditFromContext(c, {
      action: "integration.member_pin.upserted",
      resourceType: "integration_pin",
      resourceId: pinAuditResourceId(agentPackageId, integrationPackageId),
      before: pinAudit(previous),
      after: pinAudit(pin.connection_ids),
    });
    return c.json(pin);
  },
);

router.delete(
  MEMBER_PIN_ROUTE,
  requireCeiling("integrations", "connect"),
  requireSpaceContext(),
  async (c) => {
    const userId = memberPinOwner(c, "clear");
    const agentPackageId = c.req.param("agentPackageId")!;
    const integrationPackageId = c.req.param("integrationPackageId")!;
    const scope = getSpaceScope(c);
    const { previous, disabledScheduleIds } = await deletePin(
      agentWriter(c),
      scope,
      agentPackageId,
      integrationPackageId,
      userId,
    );
    await removeScheduleJobs(disabledScheduleIds);
    if (previous) {
      await recordAuditFromContext(c, {
        action: "integration.member_pin.deleted",
        resourceType: "integration_pin",
        resourceId: pinAuditResourceId(agentPackageId, integrationPackageId),
        before: pinAudit(previous.connectionIds),
        ...(disabledScheduleIds.length > 0 ? { after: { disabledScheduleIds } } : {}),
      });
    }
    return c.json({ schedules_disabled_count: disabledScheduleIds.length });
  },
);

/**
 * The owner's edit doors on the account surface: no request space, so the services reach only the
 * caller's own rows inside its credential's binding; a miss is a 404.
 */
function meEdit(c: Context<AppEnv>): ConnectionEdit {
  return { caller: connectionCaller(c, null), integrationId: null };
}

router.patch("/connections/:connectionId", requireCeiling("integrations", "connect"), async (c) => {
  const connectionId = readConnectionId(c);
  const body = await readJsonBody(c, updateConnectionSchema);
  return c.json(await applyConnectionRename(c, meEdit(c), connectionId, body.label));
});

router.put(
  "/connections/:connectionId/access",
  requireCeiling("integrations", "connect"),
  async (c) => {
    // No org context here, so a role preview names its org with X-Org-Id, as on the listing.
    if (c.req.header(VIEW_AS_HEADER) !== undefined)
      await resolveListingViewAs(c, await getUserOrganizations(c.get("user").id));
    const body = await readJsonBody(c, reachAccessSchema);
    return c.json(await applyConnectionAccess(c, meEdit(c), readConnectionId(c), body));
  },
);

router.get(
  "/connections/:connectionId/audience",
  requireCeiling("integrations", "connect"),
  async (c) => {
    // No org context here, so a role preview names its org with X-Org-Id, as on the listing.
    if (c.req.header(VIEW_AS_HEADER) !== undefined)
      await resolveListingViewAs(c, await getUserOrganizations(c.get("user").id));
    return c.json(await connectionAudience({ ...meEdit(c), connectionId: readConnectionId(c) }));
  },
);

router.put(
  "/connections/:connectionId/shares/:spaceId",
  requireCeiling("integrations", "connect"),
  async (c) => {
    await applyConnectionShare(c, meEdit(c), readConnectionId(c), readShareSpaceId(c));
    return c.body(null, 204);
  },
);

router.delete(
  "/connections/:connectionId/shares/:spaceId",
  requireCeiling("integrations", "connect"),
  async (c) => {
    await applyConnectionUnshare(c, meEdit(c), readConnectionId(c), readShareSpaceId(c));
    return c.body(null, 204);
  },
);

/**
 * `DELETE /api/me/connections/:connectionId` — destructive global delete.
 *
 * Removes the underlying `integration_connections` row — *destructive* — unless an
 * admin pin or an org default names it (409 `connection_pinned`). The caller's own
 * member pins and schedule overrides drop it (a schedule it empties is disabled);
 * `GET …/delete-impact` lists them beforehand.
 *
 * This is the ONLY entrypoint for that delete, and it is owner-scoped by
 * construction. Surfaced only from `/connections` (the user-owned management
 * page), so a member can't trigger a global delete from an agent context —
 * there they switch the agent's pick with `PUT /api/me/integration-pins/{agent}/integrations/{integration}`,
 * which stops one agent using a connection without destroying it.
 *
 * A row outside a bound credential's binding answers 204 like an unknown one.
 */
router.delete(
  "/connections/:connectionId",
  requireCeiling("integrations", "disconnect"),
  async (c) => {
    const connectionId = c.req.param("connectionId")!;

    // The id hits a `uuid` column — a non-UUID would raise PG `22P02` and surface as a 500.
    if (!z.uuid().safeParse(connectionId).success) {
      return c.body(null, 204);
    }
    const deleted = await deleteOwnConnection(connectionPrincipal(c), connectionId);
    if (!deleted) return c.body(null, 204);
    const { orgId, disabledScheduleIds } = deleted;
    await removeScheduleJobs(disabledScheduleIds);
    // A cookie session carries no org context on /me/*: the audit names the connection's org.
    await recordAuditFromContext(c, {
      action: "integration.connection.deleted",
      resourceType: "integration_connection",
      resourceId: connectionId,
      after: { disabledScheduleIds },
      orgIdOverride: orgId,
    });
    return c.body(null, 204);
  },
);

/**
 * `GET /api/me/connections/:connectionId/handoff` — the steps due on the user's
 * own machine when this connection is deleted (the `deferred` ones, flag
 * dropped), re-derived by {@link handoffStepsFor}. Not on the connection list:
 * it costs a decryption per row. An unknown, malformed or not-owned id answers
 * an empty list, the same non-disclosure as the DELETE beside it. It exists
 * only on the way to that DELETE, so it is capped as the DELETE is.
 */
router.get(
  "/connections/:connectionId/handoff",
  requireCeiling("integrations", "disconnect"),
  async (c) => {
    const connectionId = c.req.param("connectionId")!;
    const principal = connectionPrincipal(c);
    const empty = () => c.json(listResponse([]));

    if (!z.uuid().safeParse(connectionId).success) return empty();

    // Ownership and a bound credential's org (and space) ride the WHERE, so a row
    // out of reach never loads and nothing below can decrypt it.
    const [row] = await db
      .select({
        integrationId: integrationConnections.integrationId,
        authKey: integrationConnections.authKey,
      })
      .from(integrationConnections)
      .where(
        and(
          eq(integrationConnections.id, connectionId),
          actorFilter(principal.actor, integrationConnections),
          meConnectionAuthorityFilter(principal),
        ),
      )
      .limit(1);
    if (!row) return empty();

    try {
      const credentials = await getIntegrationConnectionCredentialFields(connectionId);
      if (!credentials) return empty();
      const removal = handoffStepsFor(row.integrationId, row.authKey, credentials)
        .flatMap((step) => (step.kind === "command" && step.deferred ? [step] : []))
        .map(({ deferred: _deferred, ...step }) => step);
      return c.json(listResponse(removal));
    } catch (err) {
      // No steps rather than a 500 on the way to deleting.
      logger.warn("Could not derive connection handoff steps", {
        err: String(err),
        connectionId,
      });
      return empty();
    }
  },
);

/**
 * GET /api/me/context — the caller's working context for an AI agent.
 *
 * One payload, two consumers: the platform MCP server exposes it as the
 * `get_me` tool, and external REST/MCP clients call it directly. Returns the caller's identity,
 * their role in the pinned org, and the integrations they could attach when
 * building an agent in the current space (own or shared into it) — so the
 * agent can prefer already-connected integrations and respect the caller's
 * role (operations beyond it will 403 at invoke time).
 *
 * Space context resolves as `requireSpaceContext` does: the credential's
 * space, else `X-Space-Id`; with neither, the answer is the organization-level
 * part alone (identity and org role): every list belongs to one space. With a
 * space, the payload names it: an empty list alone cannot tell an agent whether
 * nothing is there for it or it is in the wrong space.
 */
router.get("/context", optionalSpaceContext(), async (c) => {
  const actor = getActor(c);
  // Set exactly when the request named a space: `optionalSpaceContext` admitted it.
  const space = c.get("space");
  // Always set: unlike `/orgs` and `/connections`, this route runs inside org context.
  const orgId = c.get("orgId")!;

  let identity: { id: string; name: string | null; email: string | null };
  if (actor.type === "end_user") {
    // An end-user credential is always bound to its space.
    const eu = await getEndUser(getSpaceScope(c), actor.id);
    identity = { id: eu.id, name: eu.name ?? null, email: eu.email ?? null };
  } else {
    const user = c.get("user");
    if (!user) throw unauthorized("Authentication required");
    identity = { id: user.id, name: user.name ?? null, email: user.email ?? null };
  }

  // The persona's while previewing: this payload tells the model what the caller
  // may do, and every operation it names is checked against the persona.
  const role = (callerOrgRole(c) as string | undefined) ?? "end_user";
  const org = { id: orgId, role, name: c.get("orgName"), slug: c.get("orgSlug") };
  if (!space) return c.json({ user: identity, org });
  const scope = getSpaceScope(c);

  // Agents are a runnable-hint: only surface them when the caller actually holds
  // `agents:run` (otherwise the model would propose agents that 403 at invoke).
  // The list is space-scoped (same for every actor in the space), capped for prompt
  // size, and authoritative execution still re-checks RBAC at the run route.
  // Skills are a catalog read, not a runnable hint: naming them here is the same
  // disclosure `GET /api/packages/skills` makes, so they answer to `skills:read`.
  // A runner launches what someone else composed and never learns what it is
  // composed of (RBAC spec §3.4, D-B4).
  const permissions = callerPermissions(c);
  const canRun = permissions.has("agents:run");
  const canReadSkills = permissions.has("skills:read");
  // Runs and connections are enrichments like the two above, and they carry
  // more than a hint: `recent_runs` names packages, statuses and error strings,
  // and `connections` names the accounts attached in this space. A credential
  // whose ceiling excludes `runs:read` is refused by `GET /api/runs`, so it
  // must not read the same rows through this payload either. The route itself
  // stays open — a role without runs still needs its identity and org.
  const mayReadRuns = canReadRuns((p) => permissions.has(p));
  const mayReadIntegrations = permissions.has("integrations:read");
  // Resolved once for both hint listings: `home_writable` is what tells the
  // model whether a draft-only package is THIS caller's to run, and computing
  // it needs the caller's reach over every space, not the package rows.
  // `packageAccessSpaces` is memoized per request, so each listing awaits it.
  const withHomeWritable = async () => {
    const accessible = await packageAccessSpaces(c);
    return (pkg: Parameters<typeof homeWireForCaller>[0]) =>
      homeWireForCaller(pkg, accessible).home_writable;
  };
  // Beside the connections: what a connect flow would make usable here, for a caller who may run
  // one, and the integrations that bind no connection, which no connection row can name.
  const none = { data: [], truncated: false, total: 0 };
  const integrationsRead = mayReadIntegrations
    ? listUsableIntegrationsForActor(scope, connectionPrincipal(c)).then(async (usable) => ({
        usable,
        ...(await listUnconnectedIntegrations(
          scope,
          new Set(usable.map((entry) => entry.integration_package_id)),
          {
            canConnect: permissions.has("integrations:connect"),
            lifts: callerBlockLifts(c),
          },
        )),
      }))
    : Promise.resolve({
        usable: [] as Awaited<ReturnType<typeof listUsableIntegrationsForActor>>,
        connectable: none,
        unauthenticated: none,
      });
  const [
    { usable: connections, connectable, unauthenticated },
    runnable,
    activeSkills,
    recentRuns,
  ] = await Promise.all([
    integrationsRead,
    canRun
      ? Promise.all([withHomeWritable(), unofferedAssistant(c)]).then(([homeWritable, except]) =>
          listActiveAgentHints(scope, { homeWritable, except }),
        )
      : Promise.resolve({ data: [], truncated: false, total: 0 }),
    canReadSkills
      ? withHomeWritable().then((homeWritable) => listActiveSkills(scope, { homeWritable }))
      : Promise.resolve({ data: [], truncated: false, total: 0 }),
    // Actor-scoped, but still a runs read: the same permission `GET /api/runs`
    // asks for (`runs:read` ∨ `runs:read-all`, `canReadRuns`).
    mayReadRuns
      ? listRecentForActor(scope, actor)
      : Promise.resolve([] as Awaited<ReturnType<typeof listRecentForActor>>),
  ]);

  return c.json({
    user: identity,
    org,
    // `personal` as the spaces routes derive it (`spaceWireForCaller`).
    space: { id: space.id, name: space.name, personal: space.ownerUserId !== null },
    connections,
    connectable_integrations: connectable,
    unauthenticated_integrations: unauthenticated,
    recent_runs: recentRuns,
    agents: runnable,
    skills: activeSkills,
  });
});

export default router;
