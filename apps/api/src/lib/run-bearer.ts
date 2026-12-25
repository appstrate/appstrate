// SPDX-License-Identifier: Apache-2.0

/**
 * The credential of the calls a run makes on the platform as the person it serves (its Appstrate
 * tools). It names an entry of this process's memory that lives only while the run's tool source is
 * open, so no HTTP client can mint or keep one. It proves the person alone: their membership, role
 * and permissions are read at each request (`deferOrgResolution`), under the run's ceiling.
 */

import { randomBytes } from "node:crypto";
import type { Context } from "hono";
import { eq } from "drizzle-orm";
import type { AuthStrategy } from "@appstrate/core/module";
import { db } from "@appstrate/db/client";
import { touchLaunchingSessionSpaces } from "@appstrate/db/conversation-spaces";
import { user, type RunPlatformCeiling } from "@appstrate/db/schema";
import { getOrgMember } from "../services/organizations.ts";
import { listSpacesForPrincipal } from "../services/space-lookup.ts";
import {
  effectivePermissions,
  orgPermissions,
  toScopeCeiling,
  type SpaceGrant,
} from "./permissions.ts";
import { spacePermissions } from "./space-role.ts";
import type { AppEnv } from "../types/index.ts";

const PREFIX = "apprun_";
const AUTH_METHOD = "run-tools";
const RUN_EXTRA = "issuingRun";

/** The run a request comes from, and the ceiling it acts under. */
export interface IssuingRun {
  id: string;
  ceiling: RunPlatformCeiling;
}

interface RunBearerEntry {
  run: IssuingRun;
  orgId: string;
  /** The run's own space: what an act naming none defaults to. */
  spaceId: string;
  user: { id: string; email: string; name: string };
}

const open = new Map<string, RunBearerEntry>();

export interface RunBearer {
  authorization: string;
  close(): void;
}

export async function openRunBearer(
  input: Omit<RunBearerEntry, "user"> & { userId: string },
): Promise<RunBearer> {
  const { userId, ...entry } = input;
  const [person] = await db
    .select({ id: user.id, email: user.email, name: user.name })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  if (!person) throw new Error(`The person of run '${entry.run.id}' no longer exists`);
  const token = `${PREFIX}${randomBytes(32).toString("base64url")}`;
  open.set(token, { ...entry, user: person });
  return { authorization: `Bearer ${token}`, close: () => void open.delete(token) };
}

/** The spaces the person of a run may act in now under its ceiling, and what they hold in each. */
export async function ceilingReach(
  orgId: string,
  userId: string,
  { permissions, spaceIds }: RunPlatformCeiling,
): Promise<SpaceGrant[]> {
  const member = await getOrgMember(orgId, userId);
  if (!member) return [];
  const listed = await listSpacesForPrincipal(orgId, member.role, userId, userId);
  return listed.flatMap(({ space, role }) => {
    if (!role || (spaceIds && !spaceIds.includes(space.id))) return [];
    const held = effectivePermissions({
      orgPermissions: orgPermissions(member.role),
      spacePermissions: spacePermissions(role),
      ...(permissions ? { scopeCeiling: toScopeCeiling(permissions) } : {}),
    });
    return [{ spaceId: space.id, permissions: held }];
  });
}

export const runBearerStrategy: AuthStrategy = {
  id: AUTH_METHOD,
  async authenticate({ headers }) {
    const authorization = headers.get("authorization");
    if (!authorization?.startsWith(`Bearer ${PREFIX}`)) return null;
    const entry = open.get(authorization.slice("Bearer ".length));
    if (!entry) return null;
    const { run, orgId, spaceId } = entry;
    const { permissions, spaceIds: limit, chatSessionId } = run.ceiling;
    // Always a set, as an unlimited chat turn's: without one, the person's credential would reach
    // their connections in every organization, and one call could read several spaces at once.
    const spaceIds = (await ceilingReach(orgId, entry.user.id, run.ceiling)).map((g) => g.spaceId);
    return {
      user: entry.user,
      orgId,
      authMethod: AUTH_METHOD,
      principalKind: "user",
      permissions: [],
      deferOrgResolution: true,
      ...(permissions ? { scopeCeiling: permissions } : {}),
      spaceIds,
      spaceIdsRestricted: limit !== null,
      serverMinted: true,
      extra: {
        [RUN_EXTRA]: run,
        ...(spaceIds.includes(spaceId) ? { originSpaceId: spaceId } : {}),
        beforeMcpSpaceAct: async (acted: string) => {
          if (!spaceIds.includes(acted)) throw new Error("Space outside the run's reach");
          if (chatSessionId) await touchLaunchingSessionSpaces(orgId, chatSessionId, [acted]);
        },
      },
    };
  },
};

/** The run whose Appstrate tools issued this request; no other strategy's `authExtra` names one. */
export function issuingRun(c: Context<AppEnv>): IssuingRun | null {
  if (c.get("authMethod") !== AUTH_METHOD) return null;
  return (c.get("authExtra")?.[RUN_EXTRA] as IssuingRun | undefined) ?? null;
}
