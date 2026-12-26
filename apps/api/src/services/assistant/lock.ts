// SPDX-License-Identifier: Apache-2.0

/**
 * Who may change a person's assistant: that person, from the dashboard, and nobody else.
 *
 * The assistant reads what other people and other agents wrote. If one of its messages, a run it
 * launched, or any credential acting for the person could rewrite its instructions, tools, skills,
 * schedules or memory, a page it read could settle there for good. So the rule is asked by the
 * services every door shares, never by a tool. `docs/architecture/ASSISTANT.md` lists each write
 * and where it is judged.
 */

import { and, eq, isNotNull, sql, type SQL } from "drizzle-orm";
import type { Context } from "hono";
import { db } from "@appstrate/db/client";
import { packages, spaces } from "@appstrate/db/schema";
import { parseManifestSkills } from "@appstrate/core/dependencies";
import { asRecord } from "@appstrate/core/safe-json";
import type { DbOrTx } from "../../lib/db-helpers.ts";
import { ApiError, conflict, notFound } from "../../lib/errors.ts";
import { personaFor } from "../../lib/view-as.ts";
import { isDashboardSession } from "../../middleware/require-dashboard-session.ts";
import type { AppEnv } from "../../types/index.ts";

/** On whose behalf a shared service writes something an agent runs with. */
export type AgentWriter =
  /** The platform's own upkeep and provisioning: no request decided it. */
  { kind: "platform" } | { kind: "request"; userId: string; dashboard: boolean };

export const PLATFORM_WRITER: AgentWriter = { kind: "platform" };

/** The writer behind a request. A role preview is not the person at their own dashboard. */
export function agentWriter(c: Context<AppEnv>): AgentWriter {
  return {
    kind: "request",
    userId: c.get("user").id,
    dashboard: isDashboardSession(c) && !personaFor(c, c.get("orgId")),
  };
}

/** Whose assistant `packageId` is; `null` for any other package. */
export async function assistantOwner(
  packageId: string,
  executor: DbOrTx = db,
): Promise<string | null> {
  const [row] = await executor
    .select({ ownerUserId: spaces.ownerUserId })
    .from(spaces)
    .where(and(eq(spaces.assistantPackageId, packageId), isNotNull(spaces.ownerUserId)))
    .limit(1);
  return row?.ownerUserId ?? null;
}

function dashboardOnly(detail: string): ApiError {
  return new ApiError({
    status: 403,
    code: "assistant_dashboard_only",
    title: "Assistant Changed From The Dashboard Only",
    detail,
  });
}

/** The assistant's own page: its owner at the dashboard, as themselves and not under a preview. */
export function assertOwnDashboard(c: Context<AppEnv>): void {
  const writer = agentWriter(c);
  if (writer.kind === "request" && writer.dashboard) return;
  throw dashboardOnly(
    "A person's assistant is read and changed from their own dashboard, outside a role preview.",
  );
}

/**
 * Refuses a write naming someone's assistant, unless `writer` is that person at the dashboard.
 * Their other credentials are told so (403); anyone else gets the answer of a package that does
 * not exist, which is what another person's assistant is to them.
 *
 * Asked before the write rather than with it: a package is created as an assistant or never
 * becomes one, so the answer cannot turn stricter in between.
 */
export async function assertAssistantWrite(
  writer: AgentWriter,
  packageId: string,
  executor: DbOrTx = db,
): Promise<void> {
  if (writer.kind === "platform") return;
  const owner = await assistantOwner(packageId, executor);
  if (owner === null) return;
  if (owner !== writer.userId) throw notFound(`Package '${packageId}' not found`);
  if (!writer.dashboard) {
    throw dashboardOnly(
      "This agent is the person's assistant: only they change it, from the dashboard. In the chat, " +
        "propose the change with `propose_settings`; elsewhere, tell them what to change on the " +
        "My assistant page.",
    );
  }
}

/**
 * The same rule for the text of a skill the writer's own assistant declares: it is loaded with
 * every message, so rewriting it rewrites the instructions. A colleague's write follows the space
 * the skill lives in, as for any agent that uses it.
 */
export async function assertAssistantSkillWrite(
  writer: AgentWriter,
  orgId: string,
  skillId: string,
): Promise<void> {
  if (writer.kind === "platform" || writer.dashboard) return;
  const [assistant] = await db
    .select({ manifest: packages.draftManifest })
    .from(spaces)
    .innerJoin(packages, eq(packages.id, spaces.assistantPackageId))
    .where(and(eq(spaces.orgId, orgId), eq(spaces.ownerUserId, writer.userId)))
    .limit(1);
  if (!assistant) return;
  if (!parseManifestSkills(asRecord(assistant.manifest)).some(({ id }) => id === skillId)) return;
  throw dashboardOnly(
    `The person's assistant always loads the skill '${skillId}': only they change it, from the ` +
      "dashboard. Create another skill, or tell them what to change in this one.",
  );
}

/** Its runs take the draft: a launch that names a version asks for one that does not exist. */
export function assistantHasNoVersion(): ApiError {
  return conflict(
    "assistant_has_no_version",
    "A personal assistant always runs as it stands now: leave the version out. To keep a version " +
      "of it, duplicate it and publish the copy.",
  );
}

/**
 * Whether the run about to be created is one of a person's assistant (`runs.of_assistant`). A fact of
 * that moment, kept on the row: the assistant can be deleted, its runs stay private.
 */
export function ofAssistantSql(packageId: string): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${spaces} WHERE ${eq(spaces.assistantPackageId, packageId)})`;
}

/**
 * Refuses what would put an assistant in other hands: a share, an offer, a second space, another
 * owner, a version.
 */
export async function assertNotAssistant(packageId: string, act: string): Promise<void> {
  if ((await assistantOwner(packageId)) === null) return;
  throw conflict(
    "assistant_not_shareable",
    `${act} is refused for a personal assistant, which belongs to one person. Duplicate it: the ` +
      "copy is an ordinary agent, without the memory.",
  );
}
