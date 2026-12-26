// SPDX-License-Identifier: Apache-2.0

/**
 * What the session routes write and read of a conversation's own row (`chat_sessions`). Its messages,
 * and what they move on the row, are the platform's (`ctx.services.chatMessages`).
 */

import { and, asc, eq, inArray, notExists, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { db } from "@appstrate/db/client";
import { touchedSpaces } from "@appstrate/db/conversation-spaces";
import { chatSessions, chatSessionSpaces, chatSkillStatusValues, runs } from "@appstrate/db/schema";
import type { ReplyOrigin } from "@appstrate/core/module";
import { writingOriginSpace } from "@appstrate/shared-types/chat/conversation-spaces";
import type { PinnedSkill, SkillSettingsPatch } from "@appstrate/shared-types/chat/skills";

/**
 * The conversations a space filter lists: those whose touched set holds `spaceId`, and
 * those whose set is empty — one that holds no space's data belongs to every filter until
 * its first act decides.
 */
export function touchedUnder(spaceId: string): SQL {
  return sql`(EXISTS (SELECT 1 FROM ${touchedSpaces} AS touched WHERE touched.space_id = ${spaceId})
    OR NOT EXISTS (SELECT 1 FROM ${touchedSpaces} AS touched))`;
}

/** The touched set of each of `sessionIds`: origin space first, then by touch time. */
export async function touchedSpaceIds(
  sessionIds: readonly string[],
): Promise<Map<string, string[]>> {
  const touched = new Map<string, string[]>();
  if (sessionIds.length === 0) return touched;
  const rows = await db
    .select({ sessionId: chatSessions.id, spaceId: sql<string>`touched.space_id` })
    .from(chatSessions)
    .innerJoin(sql`LATERAL ${touchedSpaces} AS touched`, sql`true`)
    .where(inArray(chatSessions.id, [...sessionIds]))
    .orderBy(sql`touched.touched_at`, sql`touched.space_id`);
  for (const { sessionId, spaceId } of rows) {
    touched.set(sessionId, [...(touched.get(sessionId) ?? []), spaceId]);
  }
  return touched;
}

/**
 * Create a conversation; one that replies to a run goes on from it, and starts with its spaces. The
 * person's own one already opened there the same way is given back while it holds no message
 * (`created: false`): only one of them could answer what the run asked.
 */
export async function createSession(
  input: {
    id: string;
    orgId: string;
    userId: string;
    title: string | null;
    spaceId: string | null;
    restricted: boolean;
  },
  replyTo?: ReplyOrigin,
): Promise<{ row: typeof chatSessions.$inferSelect; created: boolean }> {
  const { id: sessionId, orgId, userId, spaceId: originSpaceId, restricted } = input;
  return writingOriginSpace(() =>
    db.transaction(async (tx) => {
      if (replyTo) {
        // Two clicks at once: alone in its statement, so that the read sees what the first one wrote.
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext(${`chat-reply:${userId}:${replyTo.headRunId}`})::bigint)`,
        );
        const [open] = await tx
          .select()
          .from(chatSessions)
          .where(
            and(
              eq(chatSessions.headRunId, replyTo.headRunId),
              eq(chatSessions.orgId, orgId),
              eq(chatSessions.userId, userId),
              sql`${chatSessions.spaceId} IS NOT DISTINCT FROM ${originSpaceId}`,
              eq(chatSessions.restricted, restricted),
              notExists(
                tx
                  .select({ id: runs.id })
                  .from(runs)
                  .where(eq(runs.messageSessionId, chatSessions.id)),
              ),
            ),
          )
          .orderBy(asc(chatSessions.createdAt), asc(chatSessions.id))
          .limit(1);
        if (open) return { row: open, created: false };
      }
      const [row] = await tx
        .insert(chatSessions)
        .values({ ...input, ...(replyTo ? { headRunId: replyTo.headRunId } : {}) })
        .returning();
      const touched = (replyTo?.spaceIds ?? []).filter((spaceId) => spaceId !== originSpaceId);
      if (touched.length > 0) {
        await tx
          .insert(chatSessionSpaces)
          .values(touched.map((spaceId) => ({ sessionId, spaceId, orgId })));
      }
      return { row: row!, created: true };
    }),
  );
}

/**
 * Write a session's skill settings (the skills PATCH): `pins` replaces the set, `pin` changes one of
 * it. Leaves `updated_at`, so a pin never reorders the sidebar. A message in progress keeps what it
 * read; the next one reads this. Returns the row, or undefined when it is gone.
 */
export async function updateSessionSkills(
  session: SQL,
  { pin, pins, skill_discovery }: SkillSettingsPatch,
): Promise<typeof chatSessions.$inferSelect | undefined> {
  // PostgreSQL evaluates the update against the latest locked row, including another tab's
  // committed pin changes. "C" matches the JS sort order of the ASCII package ids.
  const onePin =
    pin &&
    (pin.pinned
      ? sql`ARRAY(SELECT DISTINCT id COLLATE "C" FROM unnest(array_append(${chatSessions.pinnedSkills}, ${pin.id}::text)) AS ids(id) ORDER BY 1)`
      : sql`array_remove(${chatSessions.pinnedSkills}, ${pin.id}::text)`);
  const [row] = await db
    .update(chatSessions)
    .set({ skillDiscovery: skill_discovery, pinnedSkills: pins ?? onePin })
    .where(session)
    .returning();
  return row;
}

const skillStatusEntrySchema = z.object({
  status: z.enum(chatSkillStatusValues),
  chars: z.int().nonnegative().nullable().catch(null),
});

/**
 * The pins of a conversation as its DTOs carry them, with what its last message made of each: `null`
 * for a pin no message has read yet. `verdicts` is stored json, held to the contract by no CHECK: an
 * entry off it reads as not evaluated.
 */
export function pinnedSkillsOf(
  pinnedSkills: readonly string[],
  verdicts: Readonly<Record<string, unknown>>,
): PinnedSkill[] {
  return pinnedSkills.map((id) => {
    const entry = skillStatusEntrySchema.safeParse(verdicts[id]);
    return entry.success ? { id, ...entry.data } : { id, status: null, chars: null };
  });
}
