// SPDX-License-Identifier: Apache-2.0

/**
 * A person's message, from the send to its stored answer: the platform is the real one, over HTTP,
 * and only the model provider is scripted.
 */

import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import {
  chatSessions,
  files,
  llmUsage,
  modelProviderCredentials,
  runs,
  spaces,
  transcriptEntries,
} from "@appstrate/db/schema";
import { AGENT_MESSAGE_MAX_BYTES } from "@appstrate/core/agent-message";
import type { AppstrateModule, BeforeUsageParams, UsageRejection } from "@appstrate/core/module";
import { clearAllCachesLocally } from "@appstrate/core/cache";
import { RESOURCE_BLOB_MAX_BYTES } from "@appstrate/mcp-transport";
import { SPACE_DETAILS_HEADING } from "../../../src/services/chat-messages/space-details.ts";
import { logger } from "../../../src/lib/logger.ts";
import { drainAudits } from "../../../src/services/audit.ts";
import { acquirePiChatSlot } from "../../../src/services/chat-messages/seats.ts";
import { assistantOf } from "../../helpers/assistant.ts";
import { createTestContext, memberContext, type TestContext } from "../../helpers/auth.ts";
import {
  chatOf,
  fileMessage,
  lastUserText,
  emptyBase,
  platformTextOf,
  systemTextOf,
  textOf,
  useChatScript,
} from "../../helpers/chat.ts";
import { db } from "../../helpers/db.ts";
import { createOrgModel, waitUntil } from "../../helpers/run-connection-fixtures.ts";
import { PNG, seedScriptedModel } from "../../helpers/scripted-model.ts";
import {
  seedModelConfigFor,
  seedOrgModel,
  seedOrgModelProviderKey,
  seedOrgModelProviderOAuth,
  seedSpace,
  seedSpaceMember,
} from "../../helpers/seed.ts";
import { TEST_OAUTH_MODEL_ID, TEST_OAUTH_PROVIDER_ID } from "../../helpers/test-oauth-provider.ts";
import { getDiscoveredModules, withModules } from "../../helpers/test-modules.ts";
import { wireResponse } from "../../../../../packages/runner-pi/test/wire-answers.ts";

/** The model asking for an operation of the API, in `spaceId`. */
const calls = (operationId: string, spaceId: string, args: Record<string, unknown> = {}) => ({
  name: "invoke_operation",
  arguments: { operation_id: operationId, space_id: spaceId, ...args },
});

describe("a message of the chat", () => {
  let ctx: TestContext;
  let chat: ReturnType<typeof chatOf>;
  let modelId: string;
  const script = useChatScript();

  beforeEach(async () => {
    await emptyBase();
    ctx = await createTestContext();
    chat = chatOf(ctx);
    modelId = await seedScriptedModel(ctx.orgId);
  });

  /** What a refused send leaves: the conversation's row at most, with nothing in it. */
  async function expectNothingWritten() {
    expect(await db.select({ id: transcriptEntries.id }).from(transcriptEntries)).toEqual([]);
    expect(await db.select({ id: runs.id }).from(runs)).toEqual([]);
    expect(await db.select({ id: llmUsage.id }).from(llmUsage)).toEqual([]);
  }

  /** Runs `test` with a metering module that answers `judge` to every use. */
  async function withGate(
    judge: (params: BeforeUsageParams) => UsageRejection | null,
    test: () => Promise<void>,
  ): Promise<void> {
    const gate: AppstrateModule = {
      manifest: { id: "test-gate", name: "Gate", version: "0.0.0" },
      async init() {},
      hooks: { beforeUsage: async (params) => judge(params) },
    };
    // First: the first module that judges a use is the one asked.
    await withModules([gate, ...getDiscoveredModules()], test);
  }

  const problemOf = async (response: Response) => ({
    status: response.status,
    ...((await response.json()) as { code: string; param?: string; detail: string }),
  });

  it("is answered by a run of the person's assistant, metered once and stored under one id", async () => {
    const { requests } = script(() => "Hello back.");
    const id = chat.newId();
    const response = await chat.send(id, "Hello");
    expect(response.status).toBe(202);
    const accepted = (await response.json()) as Record<string, unknown>;
    const run = await chat.ended(id);
    const assistant = await assistantOf(ctx);
    expect(accepted).toEqual({ turn_id: run.id, user_entry_id: expect.any(String), uploads: [] });
    expect(run).toMatchObject({
      status: "success",
      error: null,
      messageSessionId: id,
      ofAssistant: true,
      packageId: assistant.packageId,
      spaceId: assistant.scope.spaceId,
      userId: ctx.user.id,
      runNumber: null,
      previousRunId: null,
    });

    expect(requests).toHaveLength(1);
    expect(lastUserText(requests[0]!)).toEndWith("</appstrate_context>\n\nHello");
    // The person's own words are what is served: not what the platform told the model with them.
    const entries = await chat.transcript(id);
    expect(entries.map((entry) => entry.turn_id)).toEqual([run.id, run.id, run.id]);
    expect(entries[0]).toMatchObject({
      id: String(accepted.user_entry_id),
      role: "user",
      parts: [{ type: "text", content: "Hello" }],
    });
    expect(JSON.stringify(entries)).not.toContain("appstrate_context");
    expect(entries[1]).toMatchObject({
      role: "assistant",
      parts: [{ type: "text", content: "Hello back." }],
    });
    expect(entries[2]).toMatchObject({
      type: "turn_end",
      data: { finish_reason: "stop", model_id: modelId, model_label: "scripted", step_count: 1 },
    });
    expect(await chat.session(id)).toMatchObject({ generating: false, unread: true });

    const spent = await db.select().from(llmUsage).where(eq(llmUsage.runId, run.id));
    expect(spent).toHaveLength(1);
    expect(spent[0]).toMatchObject({ chatSessionId: id, credentialSource: "org", model: modelId });
  });

  it("reads what the conversation says before it", async () => {
    const answers = ["Première réponse.", "Seconde."];
    const { requests } = script(() => answers.shift()!);
    const id = chat.newId();
    const first = await chat.say(id, "question 1");
    const second = await chat.say(id, "question 2");
    expect(second.previousRunId).toBe(first.id);
    const [, asked, answered, last] = requests[1]!.messages;
    expect(textOf(asked)).toEndWith("question 1");
    expect(textOf(answered)).toBe("Première réponse.");
    expect(textOf(last)).toEndWith("question 2");
  });

  it("gives its reasoning back to the model, until another connection serves it", async () => {
    const { requests } = script(() =>
      wireResponse("openai-completions", { reasoning: "Je pèse le pour.", text: "Oui." }),
    );
    const id = chat.newId();
    const first = await chat.say(id, "question 1");
    await chat.say(id, "question 2");
    expect(requests[1]!.messages[2]).toMatchObject({ reasoning_content: "Je pèse le pour." });

    const held = eq(modelProviderCredentials.id, first.modelCredentialId!);
    const [replaced] = await db.delete(modelProviderCredentials).where(held).returning();
    await seedOrgModelProviderKey({
      orgId: ctx.orgId,
      providerId: replaced!.providerId,
      configId: replaced!.configId!,
    });
    clearAllCachesLocally();
    const third = await chat.say(id, "question 3");
    expect(third.modelCredentialId).not.toBe(first.modelCredentialId);
    expect(textOf(requests[2]!.messages[2])).toContain("Oui.");
    expect(JSON.stringify(requests[2]!.messages)).not.toContain("Je pèse le pour.");
    // What the new connection wrote is its own again.
    await chat.say(id, "question 4");
    const given = requests[3]!.messages.filter((message) => "reasoning_content" in message);
    expect(given).toHaveLength(1);
  });

  it("gives back what each upload became, and shows the model the file, that message and later", async () => {
    const { requests } = script(() => "Lu.");
    const { uri, message } = await fileMessage(ctx, "Lis ça", { name: "notes.txt", text: "Kiwi" });
    const id = chat.newId();
    const response = await chat.post(id, { message });
    expect(response.status).toBe(202);
    const { uploads } = (await response.json()) as {
      uploads: { uri: string; file: { id: string; spaceId: string } }[];
    };
    await chat.ended(id);
    const [file] = await db.select().from(files).where(eq(files.chatSessionId, id));
    expect(uploads).toEqual([{ uri, file: { id: file!.id, spaceId: file!.spaceId } }]);
    const [stored] = await chat.transcript(id);
    expect(stored).toMatchObject({
      parts: [
        { type: "text", content: "Lis ça" },
        { type: "file", uri: `appfile://${file!.id}`, name: "notes.txt" },
      ],
    });
    await chat.say(id, "Et alors ?");
    for (const request of requests) {
      expect(textOf(request.messages[1])).toContain(
        `[Attached file: notes.txt — appfile://${file!.id} — text/plain, 4 B]`,
      );
    }
  });

  it("shows an image again by `read` once its pixels have left the request", async () => {
    // As large as a request and `read` carry.
    const image = Buffer.concat([PNG, Buffer.alloc(RESOURCE_BLOB_MAX_BYTES - PNG.length)]);
    const { message } = await fileMessage(ctx, "Regarde", {
      name: "plan.png",
      text: image,
      mime: "image/png",
    });
    const id = chat.newId();
    let uri = "";
    const { requests } = script(({ messages }) =>
      messages.at(-1)!.role === "user" && textOf(messages.at(-1)).endsWith("Regarde encore")
        ? { name: "read", arguments: { uri } }
        : "Vu.",
    );
    await chat.open(id, { message });
    const [file] = await db.select().from(files).where(eq(files.chatSessionId, id));
    uri = `appfile://${file!.id}`;
    for (const words of ["un", "deux", "Regarde encore"]) await chat.say(id, words);

    const pixels = image.toString("base64");
    const carried = requests.map(({ messages }) => JSON.stringify(messages).includes(pixels));
    // The message and the two after it, then the fourth: before `read`, and with what it returned.
    expect(carried).toEqual([true, true, true, false, true]);
    const lines = requests.map(({ messages }) => textOf(messages[1]));
    const attached = `[Attached file: plan.png — ${uri} — image/png, 700 KB`;
    for (const line of lines.slice(0, 3)) expect(line).toContain(`${attached}]`);
    for (const line of lines.slice(3)) expect(line).toContain(`${attached} — not in this request`);
  });

  it("is stored whole, however long, and read whole by the model", async () => {
    const { requests } = script(() => "Lu.");
    const id = chat.newId();
    const text = "a".repeat(100_000) + " la fin";
    await chat.say(id, text);
    expect((await chat.transcript(id))[0]).toMatchObject({ parts: [{ content: text }] });
    expect(lastUserText(requests[0]!)).toEndWith(text);
  });

  // JSON escapes each of them: such an entry is over the limit of a transcript entry.
  it.each([
    ["line breaks", "\n"],
    ["quotes", '"'],
    ["control characters", "\u0001"],
    ["accented letters", "é"],
  ])("is stored and read whole at the limit of a message, made of %s", async (_name, character) => {
    const { requests } = script(() => "Lu.");
    const id = chat.newId();
    await chat.say(id, "Bonjour");
    const repeated = (AGENT_MESSAGE_MAX_BYTES - 2) / Buffer.byteLength(character);
    const text = `a${character.repeat(repeated)}z`;
    await chat.say(id, text);

    const stored = (await chat.transcript(id)).findLast(
      (entry) => entry.kind === "message" && entry.role === "user",
    ) as { parts: { type: string; content: string }[] };
    expect(stored.parts.map(({ type, content }) => [type, content === text])).toEqual([
      ["text", true],
    ]);
    expect(lastUserText(requests[1]!).endsWith(text)).toBe(true);
  });

  describe("refused before anything is written", () => {
    const message = (parts: unknown[], id = "msg_1") => ({ id, role: "user", parts });
    const text = { type: "text", text: "Bonjour" };

    it.each<[string, Record<string, unknown>, string | RegExp]>([
      [
        "a message of no known shape",
        { message: { id: "m", role: "assistant", parts: [] } },
        /role/,
      ],
      ["a message carrying nothing", { message: message([{ type: "text", text: "" }]) }, "message"],
      [
        "a message of too many parts",
        { message: message(Array(201).fill(text)) },
        /message\.parts/,
      ],
      [
        "the browser's own history",
        { message: message([text]), messages: [message([text])] },
        /messages/,
      ],
      ["pins that are no package ids", { message: message([text]), pins: ["nope"] }, /pins/],
      [
        "a model the instance does not serve",
        { message: message([text]), modelId: "gone" },
        /not an enabled model/,
      ],
      [
        "settings the model does not take",
        { message: message([text]), generation: { reasoning_level: "high" } },
        /reasoning/i,
      ],
    ])("%s", async (_name, body, names) => {
      const { requests } = script(() => "Never.");
      const id = chat.newId();
      const refused = await problemOf(await chat.request("", "POST", { id, ...body }));
      expect(refused.status).toBe(400);
      if (typeof names === "string") expect(refused.param).toBe(names);
      else expect(JSON.stringify(refused)).toMatch(names);
      expect(requests).toEqual([]);
      await expectNothingWritten();
      // The conversation is free, if it was created at all.
      if (await chat.row(id)) expect(await chat.session(id)).toMatchObject({ generating: false });
    });

    it.each([
      ["one byte over the limit", ["a".repeat(AGENT_MESSAGE_MAX_BYTES + 1)]],
      ["over it in bytes, not in letters", [`a${"é".repeat(AGENT_MESSAGE_MAX_BYTES / 2)}`]],
      ["over it by its parts together", ["a".repeat(AGENT_MESSAGE_MAX_BYTES), "a"]],
      ["over it, all of it blank", [" ".repeat(AGENT_MESSAGE_MAX_BYTES + 1)]],
    ])("a text %s", async (_name, texts) => {
      const id = chat.newId();
      const parts = texts.map((each) => ({ type: "text", text: each }));
      expect(await problemOf(await chat.post(id, { message: message(parts) }))).toMatchObject({
        status: 400,
        code: "message_too_large",
        param: "message",
      });
      expect(await chat.row(id)).toBeUndefined();
      await expectNothingWritten();
    });

    it("an organization without a model", async () => {
      const other = await createTestContext({ orgSlug: "modelless" });
      const refused = await problemOf(await chatOf(other).send(chat.newId(), "Bonjour"));
      expect(refused).toMatchObject({ status: 409, code: "no_enabled_model" });
      expect(refused.detail).toContain("No enabled model is configured");
      await expectNothingWritten();
    });

    it("a use the metering module refuses, said once in the log", async () => {
      const asked: BeforeUsageParams[] = [];
      const info = spyOn(logger, "info");
      const refuse = (params: BeforeUsageParams) => {
        asked.push(params);
        return { code: "over_cap", message: "Soft cap reached", status: 402 };
      };
      await withGate(refuse, async () => {
        const { requests } = script(() => "Never.");
        const id = chat.newId();
        const response = await chat.send(id, "Bonjour");
        expect(response.headers.get("content-type")).toBe("application/problem+json");
        expect(await problemOf(response)).toMatchObject({
          status: 402,
          code: "over_cap",
          detail: "Soft cap reached",
        });
        expect(asked).toHaveLength(1);
        expect(asked[0]).toMatchObject({ orgId: ctx.orgId, context: "chat", sessionId: id });
        expect(requests).toEqual([]);
        await expectNothingWritten();
        expect(info.mock.calls.filter(([said]) => /admission gate/.test(said))).toHaveLength(1);
      }).finally(() => info.mockRestore());
    });

    it.each([
      ["whose use is refused", { code: "over_cap", message: "Soft cap reached", status: 402 }],
      ["its payer must renew, once its use is admitted", null],
    ])("a subscription %s", async (_name, verdict) => {
      await seedOrgModelProviderOAuth({
        orgId: ctx.orgId,
        providerId: TEST_OAUTH_PROVIDER_ID,
        accessToken: "stale",
        refreshToken: "revoked",
        expiresAt: Date.now() - 10_000,
        ownerUserId: ctx.user.id,
        createdBy: ctx.user.id,
      });
      const configId = await seedModelConfigFor(ctx.orgId, TEST_OAUTH_PROVIDER_ID);
      const dead = await createOrgModel(
        ctx.orgId,
        "Subscription",
        TEST_OAUTH_MODEL_ID,
        ctx.user.id,
        configId,
      );
      const asked: BeforeUsageParams[] = [];
      const judge = (params: BeforeUsageParams) => {
        asked.push(params);
        return verdict;
      };
      // Its owner withdrew the consent: only the renewal finds out.
      const provider = spyOn(globalThis, "fetch").mockImplementation((async () =>
        Response.json({ error: "invalid_grant" }, { status: 400 })) as unknown as typeof fetch);
      await withGate(judge, async () => {
        expect(
          await problemOf(await chat.send(chat.newId(), "un", { modelId: dead })),
        ).toMatchObject({
          status: verdict?.status ?? 409,
          code: verdict?.code ?? "needs_reconnection",
        });
      }).finally(() => provider.mockRestore());
      expect(asked).toMatchObject([{ context: "chat", credentialSource: "user" }]);
      await expectNothingWritten();
    });

    it("a model whose endpoint is in a blocked network range", async () => {
      const { requests } = script(() => "Never.");
      const { configId } = await seedOrgModelProviderKey({
        orgId: ctx.orgId,
        providerId: "openai-compatible",
        baseUrl: "http://10.0.0.7/v1",
      });
      const seeded = { orgId: ctx.orgId, configId: configId!, modelId: "local", enabled: true };
      const named = await seedOrgModel(seeded);
      const alias = await seedOrgModel({ ...seeded, aliased: true });
      const refusalOf = async (model: { id: string }) =>
        problemOf(await chat.send(chat.newId(), "Bonjour", { modelId: model.id }));
      expect(await refusalOf(named)).toMatchObject({
        status: 400,
        code: "invalid_request",
        detail: expect.stringContaining('host "10.0.0.7"'),
      });
      // An alias hides its backing.
      const hidden = await refusalOf(alias);
      expect(hidden).toMatchObject({ status: 400, code: "invalid_request" });
      expect(hidden.detail).toContain("blocked network range");
      expect(hidden.detail).not.toContain("10.0.0.7");
      expect(requests).toEqual([]);
      await expectNothingWritten();
    });

    it("a message past the seats of the instance, which may be sent again", async () => {
      script(() => "Bonjour.");
      const seats = [];
      for (let seat = acquirePiChatSlot(); seat; seat = acquirePiChatSlot()) seats.push(seat);
      const id = chat.newId();
      try {
        const response = await chat.send(id, "Bonjour");
        expect(response.headers.get("Retry-After")).toBe("5");
        expect(await problemOf(response)).toMatchObject({ status: 429, code: "chat_capacity" });
        await expectNothingWritten();
      } finally {
        for (const seat of seats) seat.release();
      }
      expect((await chat.say(id, "Bonjour")).status).toBe("success");
    });
  });

  it("gives its seat back once answered", async () => {
    script(() => "Bonjour.");
    const seats = [acquirePiChatSlot()!];
    try {
      for (let seat = acquirePiChatSlot(); seat; seat = acquirePiChatSlot()) seats.push(seat);
      seats.pop()!.release();
      expect((await chat.say(chat.newId(), "Bonjour")).status).toBe("success");
      await waitUntil("the seat of the message", () => {
        const seat = acquirePiChatSlot();
        seat?.release();
        return seat !== null;
      });
    } finally {
      for (const seat of seats) seat.release();
    }
  });

  it("keeps what was asked when the model fails, and leaves the conversation free", async () => {
    let failing = true;
    script(() =>
      failing ? Response.json({ error: { message: "No." } }, { status: 400 }) : "Bonjour.",
    );
    const id = chat.newId();
    const failed = await chat.say(id, "Bonjour");
    expect(failed.status).toBe("failed");
    const entries = await chat.transcript(id);
    expect(entries[0]).toMatchObject({ role: "user", parts: [{ content: "Bonjour" }] });
    expect(entries.at(-1)).toMatchObject({
      type: "turn_end",
      data: { finish_reason: "error", error_category: "invalid_request" },
    });
    expect(await chat.session(id)).toMatchObject({ generating: false });
    failing = false;
    expect((await chat.say(id, "Et là ?")).status).toBe("success");
  });

  describe("the conversation's title", () => {
    it("is written once, from the first exchange, and spends for the conversation alone", async () => {
      const { titles } = script(
        () => "Il fait beau.",
        () => "Météo du jour",
      );
      const id = chat.newId();
      await chat.say(id, "quel temps fait-il ?");
      await waitUntil("the title", async () => (await chat.row(id))!.title === "Météo du jour");
      expect(titles).toHaveLength(1);
      expect(JSON.stringify(titles[0]!.messages)).toContain("quel temps fait-il ?");
      expect(JSON.stringify(titles[0]!.messages)).toContain("Il fait beau.");
      await chat.say(id, "et demain ?");
      expect(titles).toHaveLength(1);
      await waitUntil(
        "the title's spend",
        async () =>
          (await db.select().from(llmUsage).where(eq(llmUsage.chatSessionId, id))).length === 3,
      );
      const spent = await db.select().from(llmUsage).where(eq(llmUsage.chatSessionId, id));
      expect(spent.filter((row) => row.runId === null)).toHaveLength(1);
    });

    it("is waited for by a process that stops", async () => {
      const written = Promise.withResolvers<string>();
      const { titles } = script(
        () => "Il fait beau.",
        () => written.promise,
      );
      const id = chat.newId();
      await chat.say(id, "quel temps fait-il ?");
      await waitUntil("the title request", async () => titles.length === 1);
      const drained = drainAudits(5_000);
      written.resolve("Météo du jour");
      expect(await drained).toMatchObject({ drained: true });
      expect((await chat.row(id))!.title).toBe("Météo du jour");
    });

    it("holds nobody: the next message goes while it is being written", async () => {
      const written = Promise.withResolvers<string>();
      const { titles } = script(
        () => "Oui.",
        () => written.promise,
      );
      const id = chat.newId();
      await chat.say(id, "un");
      await waitUntil("the title request", async () => titles.length === 1);
      expect((await chat.say(id, "deux")).status).toBe("success");
      expect((await chat.row(id))!.title).toBe("Un");
      written.resolve("Titre");
    });
  });

  describe("where it acts", () => {
    let beta: string;

    beforeEach(async () => {
      await assistantOf(ctx);
      beta = (await seedSpace({ orgId: ctx.orgId, name: "Beta" })).id;
    });

    it("tells the model where the conversation was opened, which its first message alone sets", async () => {
      const { requests } = script(() => "Oui.");
      const id = chat.newId();
      await chat.say(id, "un", { spaceId: beta });
      expect(platformTextOf(requests[0]!)).toContain(
        `This conversation was opened in Beta (\`${beta}\`).`,
      );
      expect(await chat.session(id)).toMatchObject({ spaceId: beta, space_ids: [beta] });
      await chat.say(id, "deux", { spaceId: "spc_gone", restricted: true });
      expect(await chat.session(id)).toMatchObject({ spaceId: beta, restricted: false });
      const overview = chat.newId();
      await chat.say(overview, "trois");
      expect(platformTextOf(requests[2]!)).not.toContain("This conversation was opened in");
      expect(await chat.session(overview)).toMatchObject({ spaceId: null, space_ids: [] });
    });

    it("refuses an origin the person cannot act in, or a limit without one, creating nothing", async () => {
      for (const [extra, param] of [
        [{ spaceId: "spc_gone" }, "spaceId"],
        [{ restricted: true }, "restricted"],
      ] as const) {
        const id = chat.newId();
        const refused = await problemOf(await chat.send(id, "un", extra));
        expect(refused).toMatchObject({ status: 400, param });
        expect(await chat.row(id)).toBeUndefined();
      }
    });

    it("records a space its tools act in, before the act, and that act's result reaches the model", async () => {
      const { requests } = script(({ messages }) =>
        messages.at(-1)!.role === "tool" ? "Aucun." : calls("listAgents", beta),
      );
      const id = chat.newId();
      expect((await chat.say(id, "mes agents ?")).status).toBe("success");
      expect(await chat.session(id)).toMatchObject({ space_ids: [beta] });
      expect(textOf(requests[1]!.messages.at(-1))).toContain('"status":200');
    });

    it("keeps a limited conversation in its space, whatever its tools ask for", async () => {
      const { requests } = script(({ messages }) =>
        messages.at(-1)!.role === "tool"
          ? "Je ne peux pas."
          : calls("listAgents", ctx.defaultSpaceId),
      );
      const id = chat.newId();
      await chat.say(id, "ailleurs ?", { spaceId: beta, restricted: true });
      expect(textOf(requests[1]!.messages.at(-1))).toContain("unknown_space");
      expect(await chat.session(id)).toMatchObject({ restricted: true, space_ids: [beta] });
      const [run] = await db.select().from(runs).where(eq(runs.messageSessionId, id));
      expect(run!.platformCeiling).toMatchObject({ spaceIds: [beta], chatSessionId: id });
    });

    it("keeps a limited conversation off the organization's own settings, not off its space", async () => {
      const create = calls("createSpace", ctx.defaultSpaceId, { body: { name: "Ventes" } });
      const { requests } = script(({ messages }) =>
        messages.at(-1)!.role === "tool" ? "Fait." : create,
      );
      await chat.say(chat.newId(), "un", { spaceId: ctx.defaultSpaceId, restricted: true });
      expect(textOf(requests[1]!.messages.at(-1))).toContain("not_granted");
      await chat.say(chat.newId(), "un", { spaceId: ctx.defaultSpaceId });
      expect(textOf(requests[3]!.messages.at(-1))).toContain('"status":201');
    });

    it("takes a limited conversation's uploads in the person's own space, and shows them later", async () => {
      const image = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      );
      const { scope } = await assistantOf(ctx);
      const { message } = await fileMessage(ctx, "Regarde", {
        name: "photo.png",
        mime: "image/png",
        text: image,
      });
      const { requests } = script(() => "Vu.");
      const id = chat.newId();
      await chat.open(id, { message, spaceId: beta, restricted: true });
      await chat.say(id, "encore");
      const [file] = await db.select().from(files).where(eq(files.chatSessionId, id));
      expect(file).toMatchObject({ spaceId: scope.spaceId });
      expect(await chat.session(id)).toMatchObject({ restricted: true, space_ids: [beta] });
      for (const request of requests) {
        expect(JSON.stringify(request.messages[1])).toContain(image.toString("base64"));
      }
    });

    it("details the spaces the conversation is in, or all of them when the person asks", async () => {
      const { requests } = script(() => "Oui.");
      const details = (index: number) =>
        platformTextOf(requests[index]!).split(SPACE_DETAILS_HEADING)[1] ?? "";
      await chat.say(chat.newId(), "un", { spaceId: beta });
      expect(details(0)).toContain("Beta");
      expect(details(0)).not.toContain("Default");
      await chat.say(chat.newId(), "un", { spaceId: beta, context_all_spaces: true });
      expect(details(1)).toContain("Beta");
      expect(details(1)).toContain("Default");
      for (const run of await db.select().from(runs)) {
        expect(await chat.session(run.messageSessionId!)).toMatchObject({ space_ids: [beta] });
      }
    });

    it("refuses a conversation that touched a space its author no longer reads", async () => {
      const member = await memberContext(ctx, "member", "operator");
      const theirs = chatOf(member);
      script(({ messages }) =>
        messages.at(-1)!.role === "tool" ? "Aucun." : calls("listAgents", beta),
      );
      const id = theirs.newId();
      await theirs.say(id, "un");
      await db.update(spaces).set({ visibility: "closed" }).where(eq(spaces.id, beta));
      expect((await theirs.send(id, "deux")).status).toBe(404);
    });

    it("refuses a limited conversation whose space its author can no longer act in", async () => {
      const id = chat.newId();
      script(() => "Oui.");
      const member = await memberContext(ctx, "member", "operator");
      const theirs = chatOf(member);
      await theirs.say(id, "un", { spaceId: beta, restricted: true });
      await seedSpaceMember({ spaceId: beta, userId: member.user.id, presetRole: "viewer" });
      expect(await problemOf(await theirs.send(id, "deux"))).toMatchObject({
        status: 403,
        detail: "This conversation is limited to its origin space, where you can no longer act.",
      });
      expect(await theirs.transcript(id)).toHaveLength(3);
    });
  });

  it("offers a person without `agents:write` no way to create an agent", async () => {
    const { requests } = script(({ messages }) =>
      messages.at(-1)!.role === "tool"
        ? "Je ne peux pas."
        : calls("createAgent", ctx.defaultSpaceId, { body: {} }),
    );
    const operator = await memberContext(ctx, "member", "operator");
    const theirs = chatOf(operator);
    const id = theirs.newId();
    await theirs.say(id, "crée un agent");
    expect(systemTextOf(requests[0]!)).not.toContain("`createAgent`");
    expect(textOf(requests[1]!.messages.at(-1))).toContain("not_granted");
    // The same rules hold for one who may.
    await chat.say(chat.newId(), "crée un agent");
    expect(systemTextOf(requests[2]!)).toContain("`createAgent`");
  });

  it("belongs to its author: another member's conversation is unknown", async () => {
    script(() => "Oui.");
    const id = chat.newId();
    await chat.say(id, "un");
    const other = await memberContext(ctx, "admin", "admin");
    expect((await chatOf(other).send(id, "deux")).status).toBe(404);
    expect(await db.select().from(chatSessions)).toHaveLength(1);
  });
});
