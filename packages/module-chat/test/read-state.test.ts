// SPDX-License-Identifier: Apache-2.0

/**
 * A conversation's read state and its transcript read. The watermarks are positions of the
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

describe("chat session read state and transcript", () => {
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
          parts: [
            { type: "reasoning", content: "réflexion", signature: "sig-secret" },
            { type: "text", content: text },
          ],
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

  it("pages the transcript in order, without reasoning signatures", async () => {
    const id = await createSession();
    const first = await sendMessage(id, "un");
    await answer(id, first.turnId, "réponse un");
    const second = await sendMessage(id, "deux");
    await answer(id, second.turnId, "réponse deux");

    const base = `/api/orgs/${ctx.orgId}/chat/sessions/${id}/transcript`;
    const page1 = await app.request(`${base}?limit=3`, { headers: authHeaders(ctx) });
    expect(page1.status).toBe(200);
    const body1 = (await page1.json()) as { data: Array<{ id: string }>; hasMore: boolean };
    expect(body1.data).toHaveLength(3);
    expect(body1.hasMore).toBe(true);
    expect(page1.headers.get("Link")).toContain(`after=${body1.data.at(-1)!.id}`);
    expect(JSON.stringify(body1)).not.toContain("sig-secret");

    const page2 = await app.request(`${base}?after=${body1.data.at(-1)!.id}`, {
      headers: authHeaders(ctx),
    });
    const body2 = (await page2.json()) as {
      data: Array<{ role?: string; parts?: Array<{ content?: string }> }>;
      hasMore: boolean;
    };
    expect(body2.hasMore).toBe(false);
    expect(body2.data).toHaveLength(1);
    expect(JSON.stringify(body2.data[0])).toContain("réponse deux");
  });

  it("refuses a malformed cursor and another member's conversation", async () => {
    const id = await createSession();
    const bad = await app.request(`/api/orgs/${ctx.orgId}/chat/sessions/${id}/transcript?after=x`, {
      headers: authHeaders(ctx),
    });
    expect(bad.status).toBe(400);

    const other = await createTestContext({ orgSlug: "otherorg" });
    const foreign = await app.request(`/api/orgs/${other.orgId}/chat/sessions/${id}/transcript`, {
      headers: authHeaders(other),
    });
    expect(foreign.status).toBe(404);
  });
});
