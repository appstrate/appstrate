// SPDX-License-Identifier: Apache-2.0

/** A person's assistant: the agent of their personal space the chat talks to. */

import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { ensurePersonalSpace } from "@appstrate/db/provision-org";
import { organizations, profiles, spaces } from "@appstrate/db/schema";
import {
  APPSTRATE_TOOL_NAMES,
  PLATFORM_INTEGRATION_ID,
  PLATFORM_INTEGRATION_RANGE,
} from "@appstrate/core/integration";
import { isReservedScope } from "@appstrate/core/naming";
import { ASK_USER_TOOL_NAME } from "@appstrate/core/question";
import { AFPS_SCHEMA_VERSION } from "@appstrate/core/validation";
import type { DbOrTx, Tx } from "../../lib/db-helpers.ts";
import type { SpaceScope } from "../../lib/scope.ts";
import { MEMORY_TOOL_NAMES } from "../agent-memory.ts";
import { recordAudit } from "../audit.ts";
import { CONFIG_BY_TYPE } from "../package-items/config.ts";
import { createOrgItem } from "../package-items/crud.ts";
import { activatePackageWithin } from "../space-packages.ts";
import { REQUEST_FIELD } from "./request-field.ts";

export interface Assistant {
  packageId: string;
  /** Its owner's personal space, the only one it runs in. */
  scope: SpaceScope;
  userId: string;
}

const REQUEST_MAX_CHARS = 100_000;

/**
 * What a new assistant holds: every tool of the platform integration. It decides only the runs made
 * without its owner: a message's tools are the chat's (`chat-messages/answer.ts`).
 */
const ASSISTANT_TOOLS = [
  "log",
  ...MEMORY_TOOL_NAMES,
  "run_history",
  "run_context",
  "notify",
  "start_run",
  "cancel_run",
  "propose_settings",
  ASK_USER_TOOL_NAME,
  ...APPSTRATE_TOOL_NAMES,
];

const WORDING = {
  fr: {
    name: "Mon assistant",
    instructions: "Tu m'aides dans mon travail de tous les jours.",
    message: "Demande",
    history: "Échanges précédents",
  },
  en: {
    name: "My assistant",
    instructions: "You help me with my day-to-day work.",
    message: "Request",
    history: "Earlier messages",
  },
} as const;

/**
 * What it takes outside the chat: the two fields the Responses API fills, so that a client of that
 * format talks to it unmodified. A schedule and a launch give their request in the first.
 */
const assistantInput = (wording: { message: string; history: string }) => ({
  schema: {
    type: "object",
    properties: {
      [REQUEST_FIELD]: { type: "string", title: wording.message, maxLength: REQUEST_MAX_CHARS },
      history: {
        type: "array",
        title: wording.history,
        items: {
          type: "object",
          properties: {
            role: { type: "string", enum: ["user", "assistant"] },
            text: { type: "string" },
          },
        },
      },
    },
  },
  property_order: [REQUEST_FIELD, "history"],
});

/** The assistant of `userId` in this organization; `null` while they have none. */
export async function findAssistant(
  orgId: string,
  userId: string,
  executor: DbOrTx = db,
): Promise<Assistant | null> {
  const [row] = await executor
    .select({ spaceId: spaces.id, packageId: spaces.assistantPackageId })
    .from(spaces)
    .where(
      and(
        eq(spaces.orgId, orgId),
        eq(spaces.ownerUserId, userId),
        isNull(spaces.orphanedAt),
        isNotNull(spaces.assistantPackageId),
      ),
    );
  return row ? { packageId: row.packageId!, scope: { orgId, spaceId: row.spaceId }, userId } : null;
}

/** The assistant that answers `userId`, created if they have none: see `openAssistant`. */
export async function ensureAssistant(orgId: string, userId: string): Promise<Assistant | null> {
  return (await openAssistant(orgId, userId))?.assistant ?? null;
}

/**
 * The assistant of `userId`, and whether this call created it. The platform creates it, whatever
 * the person may author. The lock on their personal space makes two calls at once find one; `null`
 * once they left the organization, also in between.
 */
export async function openAssistant(
  orgId: string,
  userId: string,
): Promise<{ assistant: Assistant; created: boolean } | null> {
  const found = await findAssistant(orgId, userId);
  if (found) return { assistant: found, created: false };

  const ensured = await db.transaction(async (tx) => {
    const space = await ensurePersonalSpace(tx, orgId, userId);
    if (!space) return null;
    const [locked] = await tx
      .select({ packageId: spaces.assistantPackageId })
      .from(spaces)
      .where(eq(spaces.id, space.id))
      .for("update");
    const scope = { orgId, spaceId: space.id };
    if (locked?.packageId) {
      return { assistant: { packageId: locked.packageId, scope, userId }, created: false };
    }
    return { assistant: await createAssistant(tx, scope, userId), created: true };
  });
  if (!ensured) return null;

  const { assistant, created } = ensured;
  if (created) {
    await recordAudit({
      orgId,
      spaceId: assistant.scope.spaceId,
      actorType: "system",
      action: "package.created",
      resourceType: "package",
      resourceId: assistant.packageId,
      after: { type: "agent", assistantOf: userId },
    });
  }
  return ensured;
}

async function createAssistant(tx: Tx, scope: SpaceScope, userId: string): Promise<Assistant> {
  const { orgId, spaceId } = scope;
  const [org] = await tx
    .select({ slug: organizations.slug })
    .from(organizations)
    .where(eq(organizations.id, orgId));
  const [profile] = await tx
    .select({ language: profiles.language })
    .from(profiles)
    .where(eq(profiles.id, userId));
  const wording = WORDING[profile?.language === "en" ? "en" : "fr"];
  // An organization may hold a slug since before the platform reserved it: no package goes under it.
  const owner = isReservedScope(org!.slug) ? `${org!.slug}-org` : org!.slug;
  // Random: an id is read by others in a run's record, and says nothing of the person.
  const packageId = `@${owner}/assistant-${crypto.randomUUID().slice(0, 8)}`;

  await createOrgItem(
    orgId,
    {
      id: packageId,
      name: wording.name,
      content: wording.instructions,
      createdBy: userId,
      homeSpaceId: spaceId,
    },
    CONFIG_BY_TYPE.agent,
    {
      name: packageId,
      version: "1.0.0",
      type: "agent",
      schema_version: AFPS_SCHEMA_VERSION,
      display_name: wording.name,
      input: assistantInput(wording),
      dependencies: { integrations: { [PLATFORM_INTEGRATION_ID]: PLATFORM_INTEGRATION_RANGE } },
      integrations_configuration: { [PLATFORM_INTEGRATION_ID]: { tools: ASSISTANT_TOOLS } },
    },
    undefined,
    tx,
  );
  await activatePackageWithin(tx, scope, packageId);
  await tx.update(spaces).set({ assistantPackageId: packageId }).where(eq(spaces.id, spaceId));
  return { packageId, scope, userId };
}
