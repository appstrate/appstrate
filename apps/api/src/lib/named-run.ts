// SPDX-License-Identifier: Apache-2.0

/**
 * A request's door on ONE run it names, messages included: the rule is `lib/run-visibility.ts`, and
 * who the request reads messages as is decided here. A list never opens messages by itself: it asks
 * {@link messageReader} when its caller asked for them (`include_messages`).
 */

import type { Context } from "hono";
import { and, eq, type SQL } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs, type RunPlatformCeiling } from "@appstrate/db/schema";
import { isDashboardSession } from "../middleware/require-dashboard-session.ts";
import { isChatMessage } from "../services/chat-messages/is-chat-message.ts";
import type { AppEnv } from "../types/index.ts";
import { getActor } from "./actor.ts";
import { notFound } from "./errors.ts";
import {
  CHAT_READ_PERMISSION,
  callerPermissions,
  callerSpaceGrant,
  type SpaceGrant,
} from "./permissions.ts";
import { credentialReachableSpaces } from "./reachable-spaces.ts";
import { ceilingReach, issuingRun } from "./run-bearer.ts";
import {
  readableMessages,
  readsRun,
  runReadCondition,
  type JudgedRun,
  type MessageReader,
} from "./run-visibility.ts";

const readsConversations = (grants: readonly SpaceGrant[]) =>
  grants.filter((g) => g.permissions.has(CHAT_READ_PERMISSION)).map((g) => g.spaceId);

/**
 * Who a request reads messages as; `null`, no one. The dashboard's own session reads its person's;
 * a message calling the platform through its tools reads those of its own conversation, no more:
 * another one would bring it the data of spaces its conversation does not record.
 */
export async function messageReader(
  c: Context<AppEnv>,
  orgId: string,
): Promise<MessageReader | null> {
  if (isDashboardSession(c)) {
    const reached = await credentialReachableSpaces(c, orgId);
    return {
      orgId,
      userId: c.get("user").id,
      spaceIds: readsConversations(
        reached.map((space) => ({ spaceId: space.id, permissions: space.permissions })),
      ),
    };
  }
  const issuer = issuingRun(c);
  if (!issuer) return null;
  return issuingMessageReader(orgId, c.get("user").id, issuer);
}

/** Who `issuer` reads messages as, a run calling the platform or launching another for `userId`. */
export async function issuingMessageReader(
  orgId: string,
  userId: string,
  issuer: { id: string; ceiling: RunPlatformCeiling },
): Promise<MessageReader | null> {
  const [run] = await db
    .select({ messageSessionId: runs.messageSessionId })
    .from(runs)
    .where(and(eq(runs.id, issuer.id), eq(runs.orgId, orgId)))
    .limit(1);
  if (!run || !isChatMessage(run)) return null;
  // The ceiling states what the message may DO; reading its own conversation is its author's right.
  const reach = await ceilingReach(orgId, userId, { ...issuer.ceiling, permissions: null });
  return {
    orgId,
    userId,
    spaceIds: readsConversations(reach),
    chatSessionId: run.messageSessionId,
  };
}

/**
 * Refuse a loaded run of the request's space the caller may not read. Hidden means 404, never
 * 403 — a 403 would confirm the run exists.
 */
export async function assertRunVisible(
  c: Context<AppEnv>,
  row: JudgedRun & { id: string },
): Promise<void> {
  const actor = getActor(c);
  if (readsRun(callerPermissions(c), actor, row)) return;
  const messages = await readableMessages([row], actor, () => messageReader(c, c.get("orgId")));
  if (!messages.has(row.id)) throw notFound("Run not found");
}

/**
 * `read` one named run under the caller's rule over `grants` (by default, their request's space).
 * Messages are looked for only when no other run answers: who reads them costs a read of its own.
 */
export async function readNamedRun<T>(
  c: Context<AppEnv>,
  read: (visibility: SQL) => Promise<T | null>,
  grants: readonly SpaceGrant[] = [callerSpaceGrant(c)],
): Promise<T | null> {
  const actor = getActor(c);
  const found = await read(runReadCondition(grants, actor));
  if (found) return found;
  const messages = await messageReader(c, c.get("orgId"));
  return messages && read(runReadCondition(grants, actor, { messages }));
}
