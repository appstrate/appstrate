// SPDX-License-Identifier: Apache-2.0

/**
 * The rows of a message, which is a run and part of a conversation: what it spent, what it called
 * and what it said are read under both and counted once.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import { connectionCalls, llmUsage, runs } from "@appstrate/db/schema";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { recordConnectionCalls } from "../../../src/services/credential-proxy/call-journal.ts";
import { recordLlmUsage, type LlmUsageEntry } from "../../../src/services/llm-usage-ledger.ts";
import { readConversation } from "../../../src/services/chat-messages/conversation.ts";
import { opensTurn } from "../../../src/services/run-continuation.ts";
import { computeRunSpend, listLlmUsage } from "../../../src/services/state/runs.ts";
import {
  appendTranscriptEntries,
  listTranscriptEntries,
} from "../../../src/services/state/transcript.ts";
import { getTestApp } from "../../helpers/app.ts";
import {
  authHeaders,
  createTestContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import { drainJournal } from "../../helpers/connection-calls.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { seedConversation, seedMessage } from "../../helpers/message-fixtures.ts";
import { seedIntegrationConnection } from "../../helpers/run-connection-fixtures.ts";
import { seedAgent, seedPackage, seedRun, seedSpace } from "../../helpers/seed.ts";

const app = getTestApp();
const AGENT = "@messages/assistant";
const CRM = "@messages/crm";

let ctx: TestContext;
let conversation: string;

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "messages" });
  await seedAgent({ id: AGENT, orgId: ctx.orgId, createdBy: ctx.user.id });
  conversation = await seedConversation(ctx);
});

const text = (role: "user" | "assistant", content: string): TranscriptEntryBody => ({
  kind: "message",
  role,
  parts: [{ type: "text", content }],
});

const ordinaryRun = (overrides: Partial<Parameters<typeof seedRun>[0]> = {}) =>
  seedRun({
    packageId: AGENT,
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    userId: ctx.user.id,
    status: "running",
    ...overrides,
  });

describe("what a message spends", () => {
  let request = 0;
  const spend = (context: Pick<LlmUsageEntry, "runId" | "chatSessionId">, costUsd: number) =>
    recordLlmUsage({
      source: "proxy",
      orgId: ctx.orgId,
      userId: ctx.user.id,
      ...context,
      credentialSource: "system",
      inputTokens: 100,
      outputTokens: 10,
      costUsd,
      pricingStatus: "priced",
      requestId: `req_spend_${++request}`,
    });

  it("is its own as a run, its conversation's as a whole, and billed once, to the conversation", async () => {
    const first = await seedMessage(ctx, AGENT, conversation);
    const second = await seedMessage(ctx, AGENT, conversation, {
      previousRunId: first.id,
      status: "running",
    });
    const ordinary = await ordinaryRun({ originChatSessionId: conversation });

    await spend({ runId: first.id }, 1);
    await spend({ runId: first.id, chatSessionId: conversation }, 2);
    // A runner's cumulative snapshot: the later one replaces the first.
    for (const costUsd of [3, 4]) {
      await recordLlmUsage(
        {
          source: "runner",
          orgId: ctx.orgId,
          runId: second.id,
          credentialSource: "system",
          inputTokens: 100 * costUsd,
          outputTokens: 10,
          costUsd,
          pricingStatus: "priced",
        },
        { onConflict: "runner-monotonic" },
      );
    }
    // What the conversation spends outside a message, its title for one.
    await spend({ chatSessionId: conversation }, 8);
    await spend({ runId: ordinary.id }, 16);

    const costOf = async (id: string) => (await computeRunSpend(id, ctx.orgId)).costUsd;
    expect(await costOf(first.id)).toBe(3);
    expect(await costOf(second.id)).toBe(4);
    expect(await costOf(ordinary.id)).toBe(16);

    const res = await app.request(`/api/orgs/${ctx.orgId}/chat/sessions/${conversation}`, {
      headers: orgOnlyHeaders(ctx),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ cost: 3 + 4 + 8 });

    // The billing's reading: one context a line, one conversation for all of its messages.
    const lines = await listLlmUsage({});
    expect(lines).toHaveLength(5);
    const billed = new Map<string, number>();
    for (const { contextType, contextId, costUsd } of lines) {
      const context = `${contextType} ${contextId}`;
      billed.set(context, (billed.get(context) ?? 0) + costUsd);
    }
    expect(Object.fromEntries(billed)).toEqual({
      [`chat ${conversation}`]: 15,
      [`run ${ordinary.id}`]: 16,
    });
  });

  it("stays its conversation's once the message is gone", async () => {
    const message = await seedMessage(ctx, AGENT, conversation);
    await spend({ runId: message.id }, 1);
    await db.delete(runs).where(eq(runs.id, message.id));
    const [line] = await db.select().from(llmUsage);
    expect(line).toMatchObject({ runId: null, chatSessionId: conversation });
    expect(await listLlmUsage({})).toMatchObject([
      { contextType: "chat", contextId: conversation, costUsd: 1 },
    ]);
  });
});

describe("the calls of a message", () => {
  const call = (runId: string) =>
    recordConnectionCalls([
      {
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        connectionId,
        integrationId: CRM,
        actor: { type: "user", id: ctx.user.id },
        apiKeyId: null,
        authMethod: "session",
        runId,
        chatSessionId: null,
        toolCallId: `toolu_${runId}`,
        method: "GET",
        host: "crm.example.com",
        outcome: "200",
        durationMs: 5,
        requestId: "req_call",
        calledAt: new Date(),
      },
    ]);
  let connectionId: string;
  type Listed = {
    data: {
      origin: string;
      runId: string | null;
      tool_call_id: string | null;
      chat_session_id: string | null;
      agent_package_id: string | null;
    }[];
  };
  const listed = async (path: string) => {
    const res = await app.request(path, { headers: authHeaders(ctx) });
    expect(res.status, await res.clone().text()).toBe(200);
    return ((await res.json()) as Listed).data;
  };

  beforeEach(async () => {
    await seedPackage({ id: CRM, orgId: ctx.orgId, type: "integration", source: "local" });
    connectionId = await seedIntegrationConnection(ctx, CRM);
  });

  it("are its conversation's, and name the message to its author alone", async () => {
    const message = await seedMessage(ctx, AGENT, conversation);
    await call(message.id);
    await drainJournal();
    const expected = {
      origin: "chat",
      chat_session_id: conversation,
      agent_package_id: null,
    };
    expect(await listed("/api/integrations/calls")).toMatchObject([
      { ...expected, runId: message.id, tool_call_id: `toolu_${message.id}` },
    ]);
    // An agent's calls are those of its runs.
    expect(await listed(`/api/integrations/calls?agent_package_id=${AGENT}`)).toEqual([]);
    // The connection's owner reads across organizations: the conversation says enough.
    expect(await listed(`/api/me/connections/${connectionId}/calls`)).toMatchObject([
      { runId: null, tool_call_id: null, chat_session_id: conversation },
    ]);

    await db.update(runs).set({ userId: null }).where(eq(runs.id, message.id));
    expect(await listed("/api/integrations/calls")).toMatchObject([
      { ...expected, runId: null, tool_call_id: null },
    ]);
  });

  it("stay the conversation's once the message is gone, not a deleted agent's", async () => {
    const message = await seedMessage(ctx, AGENT, conversation);
    await call(message.id);
    await drainJournal();
    await db.delete(runs).where(eq(runs.id, message.id));
    expect(await listed("/api/integrations/calls")).toMatchObject([
      { origin: "chat", chat_session_id: conversation, runId: null },
    ]);
    expect(await db.select().from(connectionCalls)).toHaveLength(1);
  });
});

describe("the transcript of a message", () => {
  const read = async (owner: { runId: string } | { chatSessionId: string }) =>
    (await listTranscriptEntries({ orgId: ctx.orgId }, owner, { limit: 100 })).map((entry) => [
      entry.turn_id,
      entry.kind === "message" ? entry.role : entry.type,
    ]);

  it("is one turn of its conversation's, in the order they were written", async () => {
    const first = await seedMessage(ctx, AGENT, conversation);
    await appendTranscriptEntries(
      { orgId: ctx.orgId },
      { chatSessionId: conversation, turnId: "trn_notice" },
      [{ kind: "step", type: "warning", level: "info", data: { message: "Stopped" } }],
    );
    const second = await seedMessage(ctx, AGENT, conversation, {
      previousRunId: first.id,
      entries: [
        { kind: "message", role: "system", parts: [{ type: "text", content: "You are Ada." }] },
        text("user", "And in June?"),
      ],
    });

    expect(await read({ chatSessionId: conversation })).toEqual([
      [first.id, "user"],
      [first.id, "assistant"],
      ["trn_notice", "warning"],
      [second.id, "user"],
    ]);
    expect(await read({ runId: first.id })).toEqual([
      [first.id, "user"],
      [first.id, "assistant"],
    ]);
    // Its instructions are the run's: a conversation records none.
    expect(await read({ runId: second.id })).toEqual([
      [second.id, "system"],
      [second.id, "user"],
    ]);
  });

  it("is written in turn with its conversation's own entries", async () => {
    const message = await seedMessage(ctx, AGENT, conversation, { entries: [] });
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let taken!: () => void;
    const first = new Promise<void>((resolve) => (taken = resolve));
    const scope = { orgId: ctx.orgId };
    const held = db.transaction(async (tx) => {
      await appendTranscriptEntries(scope, { runId: message.id }, [text("assistant", "One")], tx);
      taken();
      await gate;
      order.push("message");
    });
    await first;
    const beside = appendTranscriptEntries(
      scope,
      { chatSessionId: conversation, turnId: "trn_beside" },
      [text("assistant", "Two")],
    ).then(() => order.push("conversation"));
    await Bun.sleep(100);
    release();
    await Promise.all([held, beside]);
    expect(order).toEqual(["message", "conversation"]);
    expect((await read({ chatSessionId: conversation })).map(([turn]) => turn)).toEqual([
      message.id,
      "trn_beside",
    ]);
  });
});

describe("the turns a message continues", () => {
  /** The turns of the history the next message starts from, in order. */
  const turnsRead = async (sessionId: string) => {
    const { entries } = await readConversation({ orgId: ctx.orgId, sessionId });
    return [...new Set(entries.map((entry) => entry.turn_id))];
  };

  it("are its conversation's, from an agent, a version or a space to another", async () => {
    const other = await seedSpace({ orgId: ctx.orgId, name: "Other" });
    await seedAgent({ id: "@messages/second", orgId: ctx.orgId, createdBy: ctx.user.id });
    const first = await seedMessage(ctx, AGENT, conversation);
    const answered = await seedMessage(ctx, "@messages/second", conversation, {
      previousRunId: first.id,
      conversationId: first.id,
      spaceId: other.id,
      versionRef: "draft",
      // The answer to a question it asked, no word of its author.
      entries: [
        {
          kind: "message",
          role: "tool",
          parts: [{ type: "tool_call_response", id: "toolu_1", response: "yes", is_error: false }],
        },
        text("assistant", "Then I will."),
      ],
    });
    const woken = await seedMessage(ctx, AGENT, conversation, {
      previousRunId: answered.id,
      conversationId: first.id,
      entries: [{ kind: "step", type: "reprompt", level: "info", data: { message: "Run ended" } }],
    });
    expect(await turnsRead(conversation)).toEqual([first.id, answered.id, woken.id]);
  });

  it("are none of another conversation's", async () => {
    const elsewhere = await seedConversation(ctx);
    const message = await seedMessage(ctx, AGENT, elsewhere);
    expect(await turnsRead(elsewhere)).toEqual([message.id]);
    expect(await turnsRead(conversation)).toEqual([]);
  });

  it("go through one that holds no word of its author, and one that holds nothing", async () => {
    const silent = await seedMessage(ctx, AGENT, conversation, { entries: [] });
    const wordless = await seedMessage(ctx, AGENT, conversation, {
      previousRunId: silent.id,
      conversationId: silent.id,
      entries: [text("assistant", "Hello")],
    });
    const next = await seedMessage(ctx, AGENT, conversation, {
      previousRunId: wordless.id,
      conversationId: silent.id,
    });
    expect(await turnsRead(conversation)).toEqual([wordless.id, next.id]);
  });

  it("open for a run on its task alone", () => {
    const reprompt: TranscriptEntryBody = {
      kind: "step",
      type: "reprompt",
      level: "info",
      data: { message: "Go on" },
    };
    const answer: TranscriptEntryBody = { kind: "message", role: "tool", parts: [] };
    const entries = [text("user", "Hi"), text("assistant", "Hi"), answer, reprompt];
    expect(entries.map(opensTurn)).toEqual([true, false, false, false]);
  });
});

it("is kept by its conversation's deletion alone", async () => {
  const message = await seedMessage(ctx, AGENT, conversation);
  const rows = () =>
    db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.id, message.id), eq(runs.messageSessionId, conversation)));
  expect(await rows()).toHaveLength(1);
  const res = await app.request(`/api/orgs/${ctx.orgId}/chat/sessions/${conversation}`, {
    method: "DELETE",
    headers: orgOnlyHeaders(ctx),
  });
  expect(res.status).toBe(204);
  expect(await rows()).toHaveLength(0);
});
