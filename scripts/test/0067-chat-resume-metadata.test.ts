// SPDX-License-Identifier: Apache-2.0

/**
 * Migration `0067`: the retired resume sentinel becomes typed `metadata.appstrate.resume`, stored
 * connect offers spell `offered_at` (stamped with their integration), and old tool calls get the kind the
 * engine stamps today. A dry run writes nothing, a second run finds nothing, the rest stays as is.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { chatMessages, chatSessions, type ChatMessageContent } from "@appstrate/db/schema";
import {
  readAppstrateToolPartMetadata,
  resumeFromMessage,
} from "@appstrate/core/chat-turn-metadata";
import { parseConnectOffer } from "@appstrate/core/chat-contract";
import {
  pendingChatResumeMetadata,
  rewriteChatContent,
  runChatResumeMetadata,
} from "../migration/0067-chat-resume-metadata.ts";
import { truncateAll } from "../../apps/api/test/helpers/db.ts";
import { createTestContext, type TestContext } from "../../apps/api/test/helpers/auth.ts";

const SEP = "⁣";
const MARKER = `${SEP}appstrate:integration-connected${SEP}`;
const URL_ = "https://app.example.com/api/integrations/connect/start?token=t";

const tool = (name: string, input: unknown, output?: unknown) => ({
  type: `tool-${name}`,
  toolCallId: `call_${crypto.randomUUID()}`,
  state: "output-available",
  input,
  ...(output === undefined ? {} : { output }),
});

type Part = { callProviderMetadata?: unknown; output?: Record<string, unknown> };
const rewrite = (content: Record<string, unknown>) =>
  rewriteChatContent(content as unknown as ChatMessageContent);

describe("rewriteChatContent (0067)", () => {
  it("turns the sentinel into resume metadata and keeps the instruction as the text", () => {
    const text = `${MARKER}${JSON.stringify({ packageId: "@appstrate/gmail", name: "Gmail", icon: "logos:google-gmail" })}${SEP}Continue.`;
    const { content, resumes } = rewrite({
      role: "user",
      parts: [{ type: "text", text }],
      metadata: { other: 1, appstrate: { keep: true } },
    });
    expect(resumes).toBe(1);
    expect((content.parts[0] as { text: string }).text).toBe("Continue.");
    expect(resumeFromMessage(content)).toEqual({
      packageId: "@appstrate/gmail",
      name: "Gmail",
      icon: "logos:google-gmail",
    });
    expect(content.metadata).toMatchObject({ other: 1, appstrate: { keep: true } });
  });

  it("leaves a bare notice as an empty resume, and never touches an assistant message or a plain text", () => {
    const bare = rewrite({ role: "user", parts: [{ type: "text", text: `${MARKER}bare notice` }] });
    expect(resumeFromMessage(bare.content)).toEqual({});
    const echoed = { role: "assistant", parts: [{ type: "text", text: `${MARKER}{}${SEP}x` }] };
    expect(rewrite(echoed).content).toBe(echoed as unknown as ChatMessageContent);
    const plain = { role: "user", parts: [{ type: "text", text: "hello" }] };
    expect(rewrite(plain).content).toBe(plain as unknown as ChatMessageContent);
  });

  it("renames stored offers and stamps a connect operation's integration from its input", () => {
    const connect = tool(
      "invoke_operation",
      {
        operation_id: "initiateIntegrationConnect",
        path_params: { packageId: "@appstrate/gmail" },
      },
      {
        content: [],
        connectOffers: [
          {
            connect_url: URL_,
            expiresAt: "2030-01-01T00:00:00.000Z",
            offeredAt: "2026-12-01T10:00:00.000Z",
          },
        ],
      },
    );
    const run = tool(
      "run_and_wait",
      {},
      {
        connectOffers: [
          {
            connect_url: URL_,
            packageId: "@appstrate/clickup",
            offeredAt: "2026-12-01T11:00:00.000Z",
          },
        ],
      },
    );
    const { content, offers, kinds } = rewrite({ role: "assistant", parts: [connect, run] });
    const [a, b] = content.parts as Part[];
    expect([offers, kinds]).toEqual([2, 2]);
    expect(parseConnectOffer((a!.output!.connectOffers as unknown[])[0])).toEqual({
      connect_url: URL_,
      expiresAt: "2030-01-01T00:00:00.000Z",
      offered_at: "2026-12-01T10:00:00.000Z",
      packageId: "@appstrate/gmail",
    });
    expect((b!.output!.connectOffers as unknown[])[0]).toEqual({
      connect_url: URL_,
      packageId: "@appstrate/clickup",
      offered_at: "2026-12-01T11:00:00.000Z",
    });
    expect(readAppstrateToolPartMetadata(a!.callProviderMetadata)?.callKind).toEqual({
      kind: "connect",
      packageId: "@appstrate/gmail",
    });
    expect(readAppstrateToolPartMetadata(b!.callProviderMetadata)?.callKind).toEqual({
      kind: "run_and_wait",
    });
  });

  it("stamps the other kinds, keeps an existing stamp, and leaves other tools alone", () => {
    const created = tool("invoke_operation", { operation_id: "createSkill" });
    const launched = tool("invoke_operation", { operation_id: "runInline" });
    const imported = tool("import_package_file", {});
    const stamped = {
      ...tool("run_and_wait", {}),
      callProviderMetadata: { appstrate: { callKind: { kind: "run_launch" } } },
    };
    const other = tool("invoke_operation", { operation_id: "listAgents" });
    const { content, kinds } = rewrite({
      role: "assistant",
      parts: [created, launched, imported, stamped, other],
    });
    const parts = content.parts as Part[];
    expect(kinds).toBe(3);
    const kind = (p: Part) => readAppstrateToolPartMetadata(p.callProviderMetadata)?.callKind;
    expect(kind(parts[0]!)).toEqual({ kind: "package_created", packageType: "skill" });
    expect(kind(parts[1]!)).toEqual({ kind: "run_launch" });
    expect(kind(parts[2]!)).toEqual({ kind: "package_imported" });
    expect(kind(parts[3]!)).toEqual({ kind: "run_launch" });
    expect(parts[4]).toBe(other as unknown as Part);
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
      content: { role: "user", parts: [{ type: "text", text: "mentions run_and_wait" }] },
    });
    const stored = async () =>
      (await db.select().from(chatMessages).where(eq(chatMessages.seq, resume!.seq)))[0]!.content;
    const before = JSON.stringify(await stored());

    expect(await pendingChatResumeMetadata()).toEqual({
      scanned: 2,
      resumes: 1,
      offers: 0,
      kinds: 0,
      rows: 1,
    });
    await run(false);
    expect(JSON.stringify(await stored())).toBe(before);

    await run(true);
    expect(lines).toContain("0067: APPLIED — committed.");
    expect(resumeFromMessage(await stored())).toEqual({ packageId: "@a/b" });
    const after = JSON.stringify(await stored());
    expect((await pendingChatResumeMetadata()).rows).toBe(0);
    lines.length = 0;
    await run(true);
    expect(lines).toContain("left: 0");
    expect(JSON.stringify(await stored())).toBe(after);
  });
});
