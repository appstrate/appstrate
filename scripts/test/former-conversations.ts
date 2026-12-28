// SPDX-License-Identifier: Apache-2.0

/** The conversations migration `0078` finds: turns that name no run, stored for an organization. */

import { asc, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { chatSessions, runs, transcriptEntries } from "@appstrate/db/schema";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { createTestContext, type TestContext } from "../../apps/api/test/helpers/auth.ts";
import { truncateAll } from "../../apps/api/test/helpers/db.ts";
import { ensurePersonalSpaceFor } from "../../apps/api/test/helpers/personal-space.ts";
import { seedPackage } from "../../apps/api/test/helpers/seed.ts";

export const AGENT = "@acme/triage";
export const MODEL = "scripted";

const message = (role: string, parts: object[], more: object = {}) =>
  ({ kind: "message", role, parts, ...more }) as TranscriptEntryBody;
export const user = (...parts: object[]) => message("user", parts);
export const said = (content: string) => user({ type: "text", content });
export const answered = (content: string, end: object = { finish_reason: "stop" }) =>
  message("assistant", [{ type: "text", content }], { ...end, model: MODEL });
export const called = (id: string, name: string, args: object) =>
  message("assistant", [{ type: "tool_call", id, name, arguments: args }], {
    finish_reason: "tool_call",
    model: MODEL,
  });
export const returned = (id: string, ...texts: string[]) => {
  const response = { content: texts.map((text) => ({ type: "text", text })) };
  return message("tool", [{ type: "tool_call_response", id, response, is_error: false }]);
};
export const step = (type: string, data: Record<string, unknown> = {}): TranscriptEntryBody =>
  ({ kind: "step", type, level: "info", data }) as TranscriptEntryBody;

/** An empty database but for the organization `acme`, its owner and its agent {@link AGENT}. */
export async function onlyAcme(): Promise<TestContext> {
  await truncateAll();
  const ctx = await createTestContext({ orgSlug: "acme" });
  await ensurePersonalSpaceFor(ctx.orgId, ctx.user.id);
  await seedPackage({ id: AGENT, orgId: ctx.orgId, homeSpaceId: ctx.defaultSpaceId });
  return ctx;
}

const hex = () => crypto.randomUUID().replaceAll("-", "");

export async function storeConversation(
  ctx: TestContext,
  over: Partial<typeof chatSessions.$inferInsert> = {},
) {
  const id = `chs_${hex()}`;
  const own = { orgId: ctx.orgId, userId: ctx.user.id, spaceId: ctx.defaultSpaceId };
  await db.insert(chatSessions).values({ id, ...own, ...over });
  return id;
}

/** Stores `entries` as one turn of `chatSessionId`, one second apart from `after`. */
export async function storeTurn(
  ctx: TestContext,
  chatSessionId: string,
  entries: readonly TranscriptEntryBody[],
  after: number,
  turnId = `trn_${hex()}`,
) {
  const rows = await db
    .insert(transcriptEntries)
    .values(
      entries.map((entry, at) => ({
        orgId: ctx.orgId,
        chatSessionId,
        turnId,
        kind: entry.kind,
        entry,
        createdAt: new Date(after + (at + 1) * 1000),
      })),
    )
    .returning({ id: transcriptEntries.id });
  return { turnId, ids: rows.map((row) => row.id) };
}

export const messagesOf = (chatSessionId: string) =>
  db
    .select()
    .from(runs)
    .where(eq(runs.messageSessionId, chatSessionId))
    .orderBy(asc(runs.startedAt), asc(runs.id));
export const runOf = async (id: string) =>
  (await db.select().from(runs).where(eq(runs.id, id)))[0]!;
