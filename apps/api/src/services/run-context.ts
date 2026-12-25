// SPDX-License-Identifier: Apache-2.0

/** What a running run may know of itself: the answer of the run MCP server's `run_context` tool. */

import { and, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { db } from "@appstrate/db/client";
import {
  endUsers,
  organizationMembers,
  organizations,
  profiles,
  runs,
  schedules,
  spaces,
  user,
} from "@appstrate/db/schema";
import { ALL_SPACES, chatConversationPath, runPath } from "@appstrate/core/dashboard-addresses";
import { ORG_ROLES } from "@appstrate/core/permissions";
import { runNamed } from "../lib/db-helpers.ts";
import { notFound } from "../lib/errors.ts";
import { toPublicAppUrl } from "../lib/public-url.ts";
import type { SpaceScope } from "../lib/scope.ts";

const personSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("user"),
    id: z.string(),
    name: z.string(),
    email: z.string(),
    language: z.string().nullable(),
    role: z.enum(ORG_ROLES).nullable(),
  }),
  z.object({
    type: z.literal("end_user"),
    id: z.string(),
    name: z.string().nullable(),
    email: z.string().nullable(),
    externalId: z.string().nullable(),
  }),
]);

export const runContextOutputSchema = z.object({
  run: z.object({ id: z.string(), url: z.string().nullable() }),
  launched_by: z.enum(["chat", "run", "schedule", "api_key", "direct"]),
  person: personSchema.nullable(),
  organization: z.object({ id: z.string(), name: z.string() }),
  space: z.object({ id: z.string(), name: z.string(), personal: z.boolean() }),
  chat_session: z.object({ id: z.string(), url: z.string() }).nullable(),
  conversation_id: z.string(),
  schedule: z.object({ id: z.string(), name: z.string().nullable() }).nullable(),
});

type RunContext = z.output<typeof runContextOutputSchema>;

/** The root of the run's tree, the run itself outside one. */
const root = alias(runs, "root");

function selectRunContext(scope: SpaceScope, runId: string) {
  return db
    .select({
      run: {
        id: runs.id,
        packageId: runs.packageId,
        originRunId: runs.originRunId,
        originChatSessionId: runs.originChatSessionId,
        scheduleId: runs.scheduleId,
        apiKeyId: runs.apiKeyId,
        conversationId: runs.conversationId,
      },
      member: { id: user.id, name: user.name, email: user.email },
      displayName: profiles.displayName,
      language: profiles.language,
      role: organizationMembers.role,
      endUser: {
        id: endUsers.id,
        name: endUsers.name,
        email: endUsers.email,
        externalId: endUsers.externalId,
      },
      organization: { id: organizations.id, name: organizations.name },
      space: { id: spaces.id, name: spaces.name, ownerUserId: spaces.ownerUserId },
      rootOriginRunId: root.originRunId,
      rootOriginToolCallId: root.originToolCallId,
      chatSessionId: root.originChatSessionId,
      schedule: { id: schedules.id, name: schedules.name },
    })
    .from(runs)
    .innerJoin(organizations, eq(organizations.id, runs.orgId))
    .innerJoin(spaces, eq(spaces.id, runs.spaceId))
    .innerJoin(
      root,
      and(eq(root.id, sql`coalesce(${runs.rootRunId}, ${runs.id})`), eq(root.orgId, runs.orgId)),
    )
    .leftJoin(schedules, eq(schedules.id, root.scheduleId))
    .leftJoin(user, eq(user.id, runs.userId))
    .leftJoin(profiles, eq(profiles.id, user.id))
    .leftJoin(
      organizationMembers,
      and(eq(organizationMembers.userId, user.id), eq(organizationMembers.orgId, runs.orgId)),
    )
    .leftJoin(endUsers, eq(endUsers.id, runs.endUserId))
    .where(runNamed(scope, runId))
    .limit(1);
}

type RunContextRow = Awaited<ReturnType<typeof selectRunContext>>[number];

function launchedBy({ run }: RunContextRow): RunContext["launched_by"] {
  if (run.originRunId) return "run";
  if (run.scheduleId) return "schedule";
  if (run.originChatSessionId) return "chat";
  return run.apiKeyId ? "api_key" : "direct";
}

/**
 * Whether the run's actor only lends its rights: the creator of an API key that named no end-user,
 * or the account through which a run called the Appstrate MCP server, for the whole tree of the run
 * so launched. That run is a root a tool call launched outside any chat. Both origin columns count:
 * the call id may be null, and it alone outlives the launching run. It outlives a chat conversation
 * too, so a chat run whose conversation was deleted is not told apart, and names nobody.
 */
function actorIsNotServed(row: RunContextRow): boolean {
  const { run, endUser, rootOriginRunId, rootOriginToolCallId, chatSessionId } = row;
  const rootLaunchedByTool = rootOriginRunId !== null || rootOriginToolCallId !== null;
  return (rootLaunchedByTool && chatSessionId === null) || (run.apiKeyId !== null && !endUser);
}

function personOf(row: RunContextRow): RunContext["person"] {
  if (actorIsNotServed(row)) return null;
  const { member, displayName, language, role, endUser } = row;
  if (endUser) return { type: "end_user", ...endUser };
  return member && { type: "user", ...member, name: displayName ?? member.name, language, role };
}

/** The context of a run, read from its row as it stands now. */
export async function readRunContext(scope: SpaceScope, runId: string): Promise<RunContext> {
  const [row] = await selectRunContext(scope, runId);
  if (!row) throw notFound("Run not found");
  const { run, organization, space, chatSessionId, schedule } = row;
  const org = organization.id;
  return {
    run: {
      id: run.id,
      url:
        run.packageId &&
        toPublicAppUrl(runPath({ org, space: space.id }, run.packageId, run.id)).href,
    },
    launched_by: launchedBy(row),
    person: personOf(row),
    organization,
    space: { id: space.id, name: space.name, personal: space.ownerUserId !== null },
    chat_session: chatSessionId
      ? {
          id: chatSessionId,
          url: toPublicAppUrl(chatConversationPath({ org, space: ALL_SPACES }, chatSessionId)).href,
        }
      : null,
    conversation_id: run.conversationId ?? run.id,
    schedule,
  };
}
