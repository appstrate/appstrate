// SPDX-License-Identifier: Apache-2.0

/**
 * Migration `0067`: the retired resume sentinel becomes typed `metadata.appstrate.resume`. A dry run
 * writes nothing, a second run finds nothing, the rest stays as is.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { chatMessages, chatSessions, type ChatMessageContent } from "@appstrate/db/schema";
import {
  pendingChatResumeMetadata,
  rewriteChatContent,
  runChatResumeMetadata,
} from "../migration/0067-chat-resume-metadata.ts";
import { appstrateResumeSchema } from "@appstrate/core/chat-turn-metadata";
import { truncateAll } from "../../apps/api/test/helpers/db.ts";
import { createTestContext, type TestContext } from "../../apps/api/test/helpers/auth.ts";

const SEP = "\u2063";
const MARKER = `${SEP}appstrate:integration-connected${SEP}`;

const rewrite = (content: Record<string, unknown>) =>
  rewriteChatContent(content as unknown as ChatMessageContent);
/** The resume a stored user message carries, as the chat reads it. */
const read = (message: ChatMessageContent) =>
  appstrateResumeSchema.parse(
    (message.metadata as { appstrate?: { resume?: unknown } } | undefined)?.appstrate?.resume,
  );

describe("rewriteChatContent (0067)", () => {
  it("turns the sentinel into resume metadata and keeps the instruction as the text", () => {
    const text = `${MARKER}${JSON.stringify({ packageId: "@appstrate/gmail", name: "Gmail", icon: "logos:google-gmail" })}${SEP}Continue.`;
    const content = rewrite({
      role: "user",
      parts: [{ type: "text", text }],
      metadata: { other: 1 },
    });
    expect((content.parts[0] as { text: string }).text).toBe("Continue.");
    expect(content.metadata).toEqual({
      other: 1,
      appstrate: {
        resume: { packageId: "@appstrate/gmail", name: "Gmail", icon: "logos:google-gmail" },
      },
    });
  });

  it("leaves a bare notice as an empty resume, and never touches an assistant message or a plain text", () => {
    const bare = rewrite({ role: "user", parts: [{ type: "text", text: `${MARKER}bare notice` }] });
    expect(read(bare)).toEqual({});
    const echoed = { role: "assistant", parts: [{ type: "text", text: `${MARKER}{}${SEP}x` }] };
    expect(rewrite(echoed)).toBe(echoed as unknown as ChatMessageContent);
    const plain = { role: "user", parts: [{ type: "text", text: "hello" }] };
    expect(rewrite(plain)).toBe(plain as unknown as ChatMessageContent);
  });

  it("drops a field the resume schema refuses, and only that field", () => {
    const meta = { packageId: "@a/b", name: "x".repeat(201), icon: "not an icon", extra: 1 };
    const content = rewrite({
      role: "user",
      parts: [{ type: "text", text: `${MARKER}${JSON.stringify(meta)}${SEP}Go.` }],
    });
    expect(read(content)).toEqual({ packageId: "@a/b" });
  });

  it("keeps an existing resume", () => {
    const content = rewrite({
      role: "user",
      parts: [{ type: "text", text: `${MARKER}${JSON.stringify({ packageId: "@a/b" })}${SEP}Go.` }],
      metadata: { appstrate: { resume: { packageId: "@kept/one" } } },
    });
    expect(read(content)).toEqual({ packageId: "@kept/one" });
  });
});

describe("0067 — chat messages rewritten", () => {
  let ctx: TestContext;
  const lines: string[] = [];
  const run = (apply: boolean) => runChatResumeMetadata({ apply, out: (line) => lines.push(line) });

  beforeEach(async () => {
    await truncateAll();
    lines.length = 0;
    ctx = await createTestContext({ orgSlug: "mig0067" });
  });

  it("writes nothing on a dry run, rewrites once on --apply, then finds nothing", async () => {
    const sessionId = `chs_${crypto.randomUUID()}`;
    await db.insert(chatSessions).values({ id: sessionId, orgId: ctx.orgId, userId: ctx.user.id });
    const [resume] = await db
      .insert(chatMessages)
      .values({
        sessionId,
        messageId: "m1",
        content: {
          role: "user",
          parts: [
            { type: "text", text: `${MARKER}${JSON.stringify({ packageId: "@a/b" })}${SEP}Go.` },
          ],
        },
      })
      .returning({ seq: chatMessages.seq });
    await db.insert(chatMessages).values({
      sessionId,
      messageId: "m2",
      content: { role: "user", parts: [{ type: "text", text: "mentions integration-connected" }] },
    });
    const stored = async () =>
      (await db.select().from(chatMessages).where(eq(chatMessages.seq, resume!.seq)))[0]!.content;
    const before = JSON.stringify(await stored());

    expect(await pendingChatResumeMetadata()).toEqual({ scanned: 2, rewritten: 1 });
    await run(false);
    expect(JSON.stringify(await stored())).toBe(before);

    await run(true);
    expect(lines).toContain("0067: APPLIED — committed.");
    expect(read(await stored())).toEqual({ packageId: "@a/b" });
    const after = JSON.stringify(await stored());
    expect((await pendingChatResumeMetadata()).rewritten).toBe(0);
    lines.length = 0;
    await run(true);
    expect(lines).toContain("left: 0");
    expect(JSON.stringify(await stored())).toBe(after);
  });
});
