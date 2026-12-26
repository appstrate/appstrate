// SPDX-License-Identifier: Apache-2.0

/**
 * Whether a run holds Appstrate's own tools ({@link APPSTRATE_TOOL_NAMES}), and under which ceiling:
 * the one place that decides it. Judged for each launch, a replay and a continuation included, on
 * who launches and where; stored on the run (`runs.platform_ceiling`).
 */

import { and, eq } from "drizzle-orm";
import type { Context } from "hono";
import { z } from "zod";
import { db } from "@appstrate/db/client";
import { packages, spaces, type RunPlatformCeiling } from "@appstrate/db/schema";
import { isAppstrateToolName, type AppstrateToolName } from "@appstrate/core/integration";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import type { Actor } from "../lib/actor.ts";
import { dispatchOrigin } from "../lib/internal-dispatch.ts";
import { issuingRun } from "../lib/run-bearer.ts";
import { personaFor } from "../lib/view-as.ts";
import { isDashboardSession } from "../middleware/require-dashboard-session.ts";
import type { AppEnv } from "../types/index.ts";
import { isInlineShadowPackageId } from "./inline-shadow-package.ts";

const platformCeilingSchema: z.ZodType<RunPlatformCeiling> = z.strictObject({
  permissions: z.array(z.string()).nullable(),
  spaceIds: z.array(z.string()).nullable(),
  chatSessionId: z.string().nullable(),
  viewAs: z.string().optional(),
});

/** The message of the `appstrate_tools_not_given` launch warning. */
export const APPSTRATE_TOOLS_NOT_GIVEN =
  "This agent selects tools that act in Appstrate, and this run does not have them: they are given " +
  "only to an agent of your personal space that you launch there yourself, from the dashboard or " +
  "the chat.";

/** `runs.platform_ceiling` as stored; a value that does not parse gives no tools. */
export function readPlatformCeiling(stored: unknown): RunPlatformCeiling | null {
  return platformCeilingSchema.safeParse(stored).data ?? null;
}

/**
 * What launched a run. `other`: an API key, a token, an MCP client, a schedule, an application of
 * the Responses API; also a launch that says nothing.
 */
export type LaunchedFrom =
  | { kind: "dashboard" }
  | { kind: "chat"; ceiling: RunPlatformCeiling | null }
  | { kind: "run"; ceiling: RunPlatformCeiling | null }
  | { kind: "other" };

/**
 * A run or a message is known by its own bearer, or by the origin this process hands a request it
 * serves for one: through an integration that points here, it holds its person's token instead.
 */
export function requestLaunchedFrom(c: Context<AppEnv>): LaunchedFrom {
  // A preview acts as nobody, and nobody owns a personal space.
  const previewed = personaFor(c, c.get("orgId")) !== undefined;
  const run = issuingRun(c);
  if (run) {
    return { kind: run.message ? "chat" : "run", ceiling: previewed ? null : run.ceiling };
  }
  if (dispatchOrigin(c)) return { kind: "run", ceiling: null };
  return { kind: isDashboardSession(c) && !previewed ? "dashboard" : "other" };
}

/** The ceiling the run holds the Appstrate tools under; `null`: it does not hold them. */
export function platformCeilingFor(launch: {
  /** An agent someone saved, as opposed to an inline run's own. */
  savedAgent: boolean;
  /** The Appstrate tools the agent selects by name. */
  selected: readonly AppstrateToolName[];
  /** The space the agent belongs to; `null` for one that belongs to none. */
  agentHomeSpace: { id: string; ownerUserId: string | null } | null;
  launchSpaceId: string;
  actor: Actor | null;
  launchedFrom: LaunchedFrom;
}): RunPlatformCeiling | null {
  const { savedAgent, selected, agentHomeSpace, launchSpaceId, actor, launchedFrom } = launch;
  const ownAgentAtHome =
    savedAgent &&
    selected.length > 0 &&
    actor?.type === "user" &&
    agentHomeSpace !== null &&
    agentHomeSpace.ownerUserId === actor.id &&
    agentHomeSpace.id === launchSpaceId;
  if (!ownAgentAtHome) return null;
  switch (launchedFrom.kind) {
    case "dashboard":
      return { permissions: null, spaceIds: null, chatSessionId: null };
    case "chat":
    case "run":
      return launchedFrom.ceiling;
    case "other":
      return null;
  }
}

/** The Appstrate tools `specs` select by name and the space does not block: `"*"` selects none. */
export function selectedAppstrateTools(
  specs: readonly IntegrationSpawnSpec[],
): AppstrateToolName[] {
  return specs
    .filter((spec) => spec.manifest.server?.platformEndpoint)
    .flatMap((spec) =>
      (spec.toolAllowlist ?? []).filter((name) => !spec.blockedTools?.includes(name)),
    )
    .filter(isAppstrateToolName);
}

/** {@link platformCeilingFor} of a launch about to create its run, its agent's home read now. */
export async function launchPlatformCeiling(launch: {
  orgId: string;
  spaceId: string;
  packageId: string;
  actor: Actor | null;
  selected: readonly AppstrateToolName[];
  launchedFrom: LaunchedFrom;
}): Promise<RunPlatformCeiling | null> {
  const { orgId, spaceId, packageId, actor, selected, launchedFrom } = launch;
  const [home] = await db
    .select({ id: spaces.id, ownerUserId: spaces.ownerUserId })
    .from(packages)
    .innerJoin(spaces, eq(spaces.id, packages.homeSpaceId))
    .where(and(eq(packages.id, packageId), eq(packages.orgId, orgId)))
    .limit(1);
  return platformCeilingFor({
    savedAgent: !isInlineShadowPackageId(packageId),
    selected,
    agentHomeSpace: home ?? null,
    launchSpaceId: spaceId,
    actor,
    launchedFrom,
  });
}
