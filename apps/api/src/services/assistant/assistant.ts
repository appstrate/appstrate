// SPDX-License-Identifier: Apache-2.0

/** A person's assistant: the agent of their personal space the chat talks to. */

import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { ensurePersonalSpace } from "@appstrate/db/provision-org";
import { organizations, packagePersistence, profiles, spaces } from "@appstrate/db/schema";
import {
  APPSTRATE_TOOL_NAMES,
  PLATFORM_INTEGRATION_ID,
  PLATFORM_INTEGRATION_RANGE,
} from "@appstrate/core/integration";
import { AFPS_SCHEMA_VERSION } from "@appstrate/core/validation";
import type { DbOrTx, Tx } from "../../lib/db-helpers.ts";
import type { SpaceScope } from "../../lib/scope.ts";
import { MEMORY_TOOL_NAMES } from "../agent-memory.ts";
import { recordAudit } from "../audit.ts";
import { CONFIG_BY_TYPE } from "../package-items/config.ts";
import { createOrgItem } from "../package-items/crud.ts";
import { activatePackageWithin } from "../space-packages.ts";

export interface Assistant {
  packageId: string;
  /** Its owner's personal space, the only one it runs in. */
  scope: SpaceScope;
  userId: string;
}

/** What a new assistant holds: its owner writes the rest. */
const ASSISTANT_TOOLS = [
  ...MEMORY_TOOL_NAMES,
  "start_run",
  "propose_settings",
  ...APPSTRATE_TOOL_NAMES,
];

const WORDING = {
  fr: {
    name: "Mon assistant",
    description: "L'assistant personnel avec qui l'on parle dans le chat.",
    instructions: "Tu m'aides dans mon travail de tous les jours.",
  },
  en: {
    name: "My assistant",
    description: "The personal assistant the chat talks to.",
    instructions: "You help me with my day-to-day work.",
  },
} as const;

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
  // Random: an id is read by others in a run's record, and says nothing of the person.
  const packageId = `@${org!.slug}/assistant-${crypto.randomUUID().slice(0, 8)}`;

  await createOrgItem(
    orgId,
    {
      id: packageId,
      name: wording.name,
      description: wording.description,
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
      description: wording.description,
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

/**
 * `packageId` stops being anyone's assistant, and forgets the person: other people are about to
 * read and edit it. The next message creates a new one. Nothing for an ordinary agent.
 */
export async function endAssistantRole(tx: Tx, orgId: string, packageId: string): Promise<void> {
  const ended = await tx
    .update(spaces)
    .set({ assistantPackageId: null })
    .where(and(eq(spaces.orgId, orgId), eq(spaces.assistantPackageId, packageId)))
    .returning({ id: spaces.id });
  if (ended.length === 0) return;
  await tx.delete(packagePersistence).where(eq(packagePersistence.packageId, packageId));
}
