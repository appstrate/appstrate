// SPDX-License-Identifier: Apache-2.0

/**
 * A conversation's read state. The watermarks are positions of the
 * conversation's transcript: an answer advances `last_answer_entry_id` (unread until the owner
 * looks), the person's own message and `PUT …/read` advance `last_read_entry_id`, monotonically.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { chatSessions } from "@appstrate/db/schema";
import { getTestApp } from "../../../apps/api/test/helpers/app.ts";
import { truncateAll } from "../../../apps/api/test/helpers/db.ts";
import {
  createTestContext,
  authHeaders,
  type TestContext,
} from "../../../apps/api/test/helpers/auth.ts";
import { recordAnswer, storeUserEntry } from "../src/persistence.ts";
import { mintTurnId } from "../src/session-id.ts";
import { transcriptService } from "./transcript-service.ts";

const app = getTestApp();

describe("chat session read state", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "chatorg" });
  });

  async function createSession(caller = ctx): Promise<string> {
    const res = await app.request(`/api/orgs/${caller.orgId}/chat/sessions`, {
      method: "POST",
      headers: { ...authHeaders(caller), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  async function getSession(id: string) {
    const res = await app.request(`/api/orgs/${ctx.orgId}/chat/sessions/${id}`, {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { unread: boolean; title: string | null };
  }

  async function sendMessage(sessionId: string, text: string) {
    const turnId = mintTurnId();
    const position = await storeUserEntry(transcriptService, {
      orgId: ctx.orgId,
      sessionId,
      turnId,
      entry: { kind: "message", role: "user", parts: [{ type: "text", content: text }] },
      choices: {},
    });
    return { turnId, position };
  }

  async function answer(sessionId: string, turnId: string, text: string) {
    const [position] = await transcriptService.append(
      ctx.orgId,
      { chatSessionId: sessionId, turnId },
      [
        {
          kind: "message",
          role: "assistant",
          parts: [{ type: "text", content: text }],
        },
      ],
    );
    await recordAnswer(sessionId, position!);
    return position!;
  }

  it("titles the conversation from its first message, which leaves it read", async () => {
    const id = await createSession();
    await sendMessage(id, "quel temps fait-il ?");
    const session = await getSession(id);
    expect(session.title).toBe("Quel temps fait-il ?");
    expect(session.unread).toBe(false);
  });

  it("is unread once an answer lands, and read again after PUT …/read", async () => {
    const id = await createSession();
    const { turnId } = await sendMessage(id, "bonjour");
    await answer(id, turnId, "Salut");
    expect((await getSession(id)).unread).toBe(true);

    const res = await app.request(`/api/orgs/${ctx.orgId}/chat/sessions/${id}/read`, {
      method: "PUT",
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(204);
    expect((await getSession(id)).unread).toBe(false);
  });

  it("never moves a watermark back", async () => {
    const id = await createSession();
    const { turnId } = await sendMessage(id, "bonjour");
    const position = await answer(id, turnId, "Salut");
    await recordAnswer(id, position - 1);
    const [row] = await db
      .select({ answer: chatSessions.lastAnswerEntryId })
      .from(chatSessions)
      .where(eq(chatSessions.id, id));
    expect(row!.answer).toBe(position);
  });
});
