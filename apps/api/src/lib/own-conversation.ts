// SPDX-License-Identifier: Apache-2.0

import { and, eq, exists, sql, type SQL } from "drizzle-orm";
import type { Actor } from "@appstrate/connect";
import { db } from "@appstrate/db/client";
import { withAssistant } from "@appstrate/db/conversation-spaces";
import { chatSessions } from "@appstrate/db/schema";

/**
 * Whether the chat session is the actor's own, as a condition to AND: a conversation is private to
 * its author, whatever `runs:read-all` opens. Another member's, another organization's, a named
 * conversation and an unknown one all match nothing, so a list never tells which session ids exist.
 */
export function ownConversation(orgId: string, chatSessionId: string, actor: Actor | null): SQL {
  if (actor?.type !== "user") return sql`false`;
  return exists(
    db
      .select({ id: chatSessions.id })
      .from(chatSessions)
      .where(
        and(
          eq(chatSessions.id, chatSessionId),
          eq(chatSessions.orgId, orgId),
          eq(chatSessions.userId, actor.id),
          withAssistant,
        ),
      ),
  );
}
