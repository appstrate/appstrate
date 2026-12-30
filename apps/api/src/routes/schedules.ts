// SPDX-License-Identifier: Apache-2.0

import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { listResponse, parseStrictQuery } from "@appstrate/core/list-query";
import { readJsonBody } from "@appstrate/core/request-body";
import type { AppEnv } from "../types/index.ts";
import { getActor, actorFromIds } from "../lib/actor.ts";
import { assertIfMatch, setEtag } from "../lib/conditional-request.ts";
import { notFound } from "../lib/errors.ts";
import { activeSpacesForAgentVersion } from "../lib/launch-spaces.ts";
import { packageIdFilter } from "../lib/list-query.ts";
import { callerSpaceGrant, type SpaceGrant } from "../lib/permissions.ts";
import { requireRunsRead, runVisibilityFilter } from "../lib/run-visibility.ts";
import { getSpaceScope, type SpaceScope } from "../lib/scope.ts";
import { actorRunSpaces } from "../lib/space-lookup.ts";
import { requireActiveAgent, requireAgent } from "../middleware/guards.ts";
import { rateLimit } from "../middleware/rate-limit.ts";
import { requirePermission } from "../middleware/require-permission.ts";
import { agentWriter, assertAssistantWrite } from "../services/assistant/lock.ts";
import { recordAuditFromContext } from "../services/audit.ts";
import {
  assertMayGovern,
  createScheduleSchema,
  mayGovernScheduleActor,
  prepareScheduleCreate,
  prepareScheduleUpdate,
  scheduleCreatedAudit,
  scheduleVersion,
  selectedActor,
  updateScheduleSchema,
} from "../services/schedule-writes.ts";
import {
  listSchedules,
  listPackageSchedules,
  loadSchedule,
  createSchedule,
  updateSchedule,
  deleteSchedule,
} from "../services/scheduler.ts";
import { listScheduleRuns } from "../services/state/runs.ts";
import { respondScopedRunList } from "./runs.ts";
import { SCOPED_PACKAGE_ROUTE } from "./scoped-package-route.ts";

/** Where the same schedule can be armed, with its writer's grant and its firing actor's reach. */
async function inactiveScheduleAlternatives(c: Context<AppEnv>) {
  const body = await readJsonBody(c, createScheduleSchema);
  const actor = selectedActor(body.actor) ?? getActor(c);
  // An end-user belongs to one space. A writer may consult another member's
  // reach only when allowed to name them as the schedule's actor.
  if (actor.type === "end_user" || !mayGovernScheduleActor(c, actor)) return [];
  const candidates = await activeSpacesForAgentVersion(
    c,
    ["schedules:write"],
    body.version_override,
    body.dependency_overrides,
  );
  const runnable = await actorRunSpaces(
    actor,
    c.get("orgId"),
    candidates.map(({ id }) => id),
  );
  return candidates.filter(({ id }) => runnable.has(id));
}

/** The query of `GET /api/schedules` and `GET /api/orgs/{orgId}/schedules`: strict, an unknown parameter is a 400. */
const scheduleListQuerySchema = z.object({ packageId: packageIdFilter }).strict();

/**
 * The schedule list over `grants`: `GET /api/schedules` and `GET /api/orgs/{orgId}/schedules`. The
 * caller is the VIEWER of the run counters (`unread_count` is recipient-scoped), never the
 * schedules' own execution actor.
 */
export async function respondScheduleList(c: Context<AppEnv>, orgId: string, grants: SpaceGrant[]) {
  const { packageId } = parseStrictQuery(c, scheduleListQuerySchema);
  return c.json(listResponse(await listSchedules(orgId, grants, getActor(c), { packageId })));
}

/**
 * One schedule of the spaces of `grants`: `GET /api/schedules/{id}` (one grant) and
 * `GET /api/orgs/{orgId}/schedules/{id}` (one per space).
 */
export async function respondSchedule(c: Context<AppEnv>, orgId: string, grants: SpaceGrant[]) {
  const id = c.req.param("id")!;
  const [schedule] = await listSchedules(orgId, grants, getActor(c), { id });
  if (!schedule) throw notFound(`Schedule '${id}' not found`);
  setEtag(c, scheduleVersion(schedule));
  return c.json(schedule);
}

/**
 * The bare schedule row for the two write routes (no per-caller counters), or the 404 every
 * `/schedules/:id` route answers. Who may act on it is the route's `assertMayGovern`.
 */
async function loadScheduleOr404(id: string, scope: SpaceScope) {
  const schedule = await loadSchedule(id, scope);
  if (!schedule) {
    throw notFound(`Schedule '${id}' not found`);
  }
  return schedule;
}

export function createSchedulesRouter() {
  const router = new Hono<AppEnv>();

  // GET /api/schedules — list all schedules (space-scoped)
  router.get("/schedules", requirePermission("schedules", "read"), (c) =>
    respondScheduleList(c, getSpaceScope(c).orgId, [callerSpaceGrant(c)]),
  );

  // GET /api/agents/:scope/:name/schedules — list schedules for an agent
  router.get(
    `/agents/${SCOPED_PACKAGE_ROUTE}/schedules`,
    requirePermission("schedules", "read"),
    requireAgent(),
    async (c) => {
      const scope = getSpaceScope(c);
      const agent = c.get("package");
      const schedules = await listPackageSchedules(
        scope,
        agent.id,
        getActor(c),
        runVisibilityFilter(c),
      );
      return c.json(listResponse(schedules));
    },
  );

  // POST /api/agents/:scope/:name/schedules — create a schedule
  // A schedule pinned to `draft` — or carrying a draft
  // dependency override — is an author's act, judged in the handler against the
  // package's home space (`403 draft_not_writable`).
  router.post(
    `/agents/${SCOPED_PACKAGE_ROUTE}/schedules`,
    rateLimit(10),
    requirePermission("schedules", "write"),
    requireAgent(),
    // Arming a schedule is an execution decision, so it asks the execution
    // question now rather than leaving the first tick to discover it. LISTING
    // the schedules of a switched-off agent is a read and does not.
    requireActiveAgent(inactiveScheduleAlternatives),
    async (c) => {
      const agent = c.get("package");
      // Before the body: whoever may not schedule it has nothing to fix there.
      await assertAssistantWrite(agentWriter(c), agent.id);

      const data = await readJsonBody(c, createScheduleSchema);

      const scope = getSpaceScope(c);
      const { actor, write, warnings } = await prepareScheduleCreate(c, agent, data);
      const schedule = await createSchedule(agentWriter(c), scope, agent.id, actor, write);
      await recordAuditFromContext(c, scheduleCreatedAudit(agent.id, actor, schedule));
      setEtag(c, scheduleVersion(schedule));
      return c.json({ ...schedule, warnings }, 201);
    },
  );

  // GET /api/schedules/:id — get a single schedule
  router.get("/schedules/:id", requirePermission("schedules", "read"), (c) =>
    respondSchedule(c, getSpaceScope(c).orgId, [callerSpaceGrant(c)]),
  );

  // PATCH /api/schedules/:id — merge-update a schedule (RFC 7396)
  // Same draft authority as the create route, asked of the package the stored
  // schedule points at.
  router.patch("/schedules/:id", requirePermission("schedules", "write"), async (c) => {
    const id = c.req.param("id")!;
    const scope = getSpaceScope(c);
    const existing = await loadScheduleOr404(id, scope);
    assertMayGovern(c, actorFromIds(existing.userId, existing.endUserId), "write");
    await assertAssistantWrite(agentWriter(c), existing.packageId);
    // Optional: a client holding the row's ETag refuses to overwrite a write it has not seen.
    // The compare-and-set in `updateSchedule` still guards the window inside this request.
    assertIfMatch(c, scheduleVersion(existing));

    const data = await readJsonBody(c, updateScheduleSchema);

    const { write, warnings, audit } = await prepareScheduleUpdate(c, existing, data);
    const schedule = await updateSchedule(
      agentWriter(c),
      scope,
      existing,
      write,
      // `write.actor` is the schedule's (possibly re-pointed) execution
      // identity; the run counters in the response belong to whoever is
      // looking at it.
      getActor(c),
      runVisibilityFilter(c),
    );
    if (audit) await recordAuditFromContext(c, audit);
    setEtag(c, scheduleVersion(schedule));
    return c.json({ ...schedule, warnings });
  });

  // DELETE /api/schedules/:id — delete a schedule
  router.delete("/schedules/:id", requirePermission("schedules", "delete"), async (c) => {
    const id = c.req.param("id")!;
    const scope = getSpaceScope(c);
    const existing = await loadScheduleOr404(id, scope);
    assertMayGovern(c, actorFromIds(existing.userId, existing.endUserId), "write");
    await deleteSchedule(agentWriter(c), scope, id);
    await recordAuditFromContext(c, {
      action: "schedule.deleted",
      resourceType: "schedule",
      resourceId: id,
    });
    return c.body(null, 204);
  });

  // GET /api/schedules/:id/runs — list runs for a schedule
  // Two permissions, because the response is two resources: the schedule
  // names the rows, but every field of them is a run. `schedules:read` alone
  // is a legal, grantable scope set, so without the run gate a credential with
  // no run permission at all reads the full enriched run projection — input,
  // result, checkpoint, error, context snapshot, cost.
  router.get("/schedules/:id/runs", requirePermission("schedules", "read"), requireRunsRead, (c) =>
    respondScopedRunList(c, c.req.param("id")!, listScheduleRuns),
  );

  return router;
}
