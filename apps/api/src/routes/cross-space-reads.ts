// SPDX-License-Identifier: Apache-2.0

/**
 * The reads spanning the spaces of one organization — runs and their summary, schedules, files,
 * the package indexes, an agent's memory, the integrations' calls and the
 * caller's notifications, and one run, schedule, file or notification found in
 * whichever space holds it: read-only. Each is its single-space twin with one grant per space it admits.
 */

import { Hono, type Context } from "hono";
import {
  packagePermission,
  packageSightPermissions,
  RUNS_READ_PERMISSIONS,
} from "@appstrate/core/permissions";
import type { PACKAGE_TYPE_ROUTE_SEGMENT } from "@appstrate/core/package-files";
import type { PackageType } from "@appstrate/core/validation";
import type { AppEnv } from "../types/index.ts";
import { requireOrgPathMembership } from "../middleware/org-path-context.ts";
import { rateLimit } from "../middleware/rate-limit.ts";
import { requireAnyCeiling } from "../middleware/require-permission.ts";
import { reachAcrossSpaces, readableSpacesAcross } from "../lib/reachable-spaces.ts";
import { readsAgentContent, type Permission, type SpaceGrant } from "../lib/permissions.ts";
import { notFound } from "../lib/errors.ts";
import { parseEmptyQuery } from "../lib/list-query.ts";
import { fileAccessWithGrants } from "../lib/file-access.ts";
import type { SpacesScope } from "../lib/scope.ts";
import { respondRun, respondRunList, respondRunsSummary } from "./runs.ts";
import { respondSchedule, respondScheduleList } from "./schedules.ts";
import { respondFile, respondFileList } from "./files.ts";
import { respondAgentIndex, respondAgentPersistence } from "./agents.ts";
import { packagePlacementsInSpaces } from "../services/space-packages.ts";
import { agentNotFound } from "../middleware/guards.ts";
import { SCOPED_PACKAGE_ROUTE } from "./scoped-package-route.ts";
import { respondPackageIndex } from "./packages.ts";
import {
  respondConnectionUsage,
  respondSpaceConnectionCalls,
  respondUnusedAccess,
} from "./connection-calls-handler.ts";
import {
  NOTIFICATION_FEED_CEILING,
  respondNotification,
  respondNotificationList,
  respondUnreadNotificationCount,
} from "./notifications.ts";

/**
 * The package indexes served across spaces besides the agents' own, each with
 * its `GET /api/packages/{segment}` path segment — spelled out so the route
 * table reads as literals, and checked against `PACKAGE_TYPE_ROUTE_SEGMENT`.
 */
const INDEXED_PACKAGE_TYPES = [
  { type: "skill", segment: "skills" },
  { type: "integration", segment: "integrations" },
] as const satisfies readonly {
  [T in PackageType]: { type: T; segment: (typeof PACKAGE_TYPE_ROUTE_SEGMENT)[T] };
}[PackageType][];

/**
 * The handlers of one list spanning the spaces of `:orgId`. `permissions`
 * (any one admits) is both the ceiling a delegated credential must name — a
 * 403, not an empty page — and the per-space grant that keeps a space: that
 * grant list IS the authorization. The spaces resolve before `list` reads the
 * query, so a refused end-user is a 403 whatever its query.
 */
function readAcrossSpaces(
  permissions: readonly Permission[],
  list: (c: Context<AppEnv>, orgId: string, grants: SpaceGrant[]) => Promise<Response>,
) {
  return [
    requireOrgPathMembership,
    requireAnyCeiling(permissions),
    async (c: Context<AppEnv>) => {
      const orgId = c.req.param("orgId")!;
      return list(c, orgId, await readableSpacesAcross(c, orgId, permissions));
    },
  ] as const;
}

/**
 * The handlers of the caller's own feed across the spaces of `:orgId`: its space
 * route asks no role grant, so every space the caller holds a role in admits it;
 * {@link NOTIFICATION_FEED_CEILING} caps a delegated credential.
 */
function readOwnAcrossSpaces(
  respond: (c: Context<AppEnv>, reach: SpacesScope) => Promise<Response>,
) {
  return [
    requireOrgPathMembership,
    requireAnyCeiling(NOTIFICATION_FEED_CEILING),
    async (c: Context<AppEnv>) => {
      const orgId = c.req.param("orgId")!;
      const spaces = await reachAcrossSpaces(c, orgId);
      return respond(c, { orgId, spaceIds: spaces.map((space) => space.id) });
    },
  ] as const;
}

/** An index whose single-space twin reads no query: the org route still refuses one. */
const withEmptyQuery =
  (list: (c: Context<AppEnv>, orgId: string, grants: SpaceGrant[]) => Promise<Response>) =>
  (c: Context<AppEnv>, orgId: string, grants: SpaceGrant[]) => {
    parseEmptyQuery(c);
    return list(c, orgId, grants);
  };

/**
 * The handlers of one integration's figures across spaces. They count every space of the reach,
 * the ones that no longer place the integration included, as the calls list does; a 404 when none
 * of them places it.
 */
function readIntegrationAcrossSpaces(
  respond: typeof respondConnectionUsage,
  admits: (grant: SpaceGrant) => boolean = () => true,
) {
  return readAcrossSpaces(["integrations:configure"], async (c, orgId, reached) => {
    const packageId = `${c.req.param("scope")}/${c.req.param("name")}`;
    const grants = reached.filter(admits);
    const placements = await packagePlacementsInSpaces(
      orgId,
      packageId,
      grants.map((g) => g.spaceId),
      "integration",
    );
    if (!placements.length) throw notFound(`Integration '${packageId}' not found`);
    return respond(c, orgId, grants, packageId);
  });
}

export function createCrossSpaceReadsRouter() {
  const router = new Hono<AppEnv>();

  router.get("/:orgId/runs", ...readAcrossSpaces(RUNS_READ_PERMISSIONS, respondRunList));
  router.get(
    "/:orgId/runs/summary",
    ...readAcrossSpaces(RUNS_READ_PERMISSIONS, respondRunsSummary),
  );
  router.get("/:orgId/runs/:id", ...readAcrossSpaces(RUNS_READ_PERMISSIONS, respondRun));
  router.get("/:orgId/schedules", ...readAcrossSpaces(["schedules:read"], respondScheduleList));
  router.get("/:orgId/schedules/:id", ...readAcrossSpaces(["schedules:read"], respondSchedule));
  router.get("/:orgId/files", rateLimit(120), ...readAcrossSpaces(["files:read"], respondFileList));
  // Mints a preview token, rate-limited as its single-space twin.
  router.get(
    "/:orgId/files/:id",
    rateLimit(120),
    ...readAcrossSpaces(["files:read"], (c, orgId, grants) =>
      respondFile(c, orgId, fileAccessWithGrants(c, orgId, grants)),
    ),
  );
  router.get(
    "/:orgId/agents",
    ...readAcrossSpaces(packageSightPermissions("agent"), withEmptyQuery(respondAgentIndex)),
  );
  // One agent's memory in every space that reads it where the caller reads persistence.
  router.get(
    `/:orgId/agents/${SCOPED_PACKAGE_ROUTE}/persistence`,
    ...readAcrossSpaces(["persistence:read"], async (c, orgId, grants) => {
      const packageId = `${c.req.param("scope")}/${c.req.param("name")}`;
      const placements = await packagePlacementsInSpaces(
        orgId,
        packageId,
        grants.map((g) => g.spaceId),
        "agent",
      );
      if (!placements.length) throw agentNotFound(packageId);
      const ids = new Set(placements.map((row) => row.id));
      return respondAgentPersistence(
        c,
        packageId,
        grants.filter((g) => ids.has(g.spaceId)),
      );
    }),
  );

  // Rate-limited as their single-space twins.
  router.get(
    "/:orgId/integrations/calls",
    rateLimit(60),
    ...readAcrossSpaces(["integrations:configure"], respondSpaceConnectionCalls),
  );
  router.get(
    `/:orgId/integrations/${SCOPED_PACKAGE_ROUTE}/usage`,
    rateLimit(60),
    ...readIntegrationAcrossSpaces(respondConnectionUsage),
  );
  router.get(
    `/:orgId/integrations/${SCOPED_PACKAGE_ROUTE}/unused-access`,
    rateLimit(60),
    ...readIntegrationAcrossSpaces(respondUnusedAccess, (g) => readsAgentContent(g.permissions)),
  );

  router.get("/:orgId/notifications", ...readOwnAcrossSpaces(respondNotificationList));
  router.get(
    "/:orgId/notifications/unread-count",
    ...readOwnAcrossSpaces(respondUnreadNotificationCount),
  );
  router.get("/:orgId/notifications/:id", ...readOwnAcrossSpaces(respondNotification));

  for (const { type, segment } of INDEXED_PACKAGE_TYPES) {
    router.get(
      `/:orgId/packages/${segment}`,
      ...readAcrossSpaces(
        [packagePermission(type, "read")],
        withEmptyQuery((c, orgId, grants) =>
          respondPackageIndex(
            c,
            type,
            orgId,
            grants.map((g) => g.spaceId),
          ),
        ),
      ),
    );
  }

  return router;
}
