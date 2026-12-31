// SPDX-License-Identifier: Apache-2.0

/**
 * What the Responses API refuses, as the official client meets it: the code and status of each
 * refusal, OpenAI's error body wherever the refusal comes from, no run left behind, and no retry of
 * what will not change.
 */

import { describe, expect, it } from "bun:test";
import OpenAI from "openai";
import type { ResponseCreateParamsBase, ResponseInput } from "openai/resources/responses/responses";
import { eq } from "drizzle-orm";
import { AGENT_MESSAGE_MAX_BYTES } from "@appstrate/core/agent-message";
import { runs } from "@appstrate/db/schema";
import { authHeaders, memberContext } from "../../helpers/auth.ts";
import { MAX_REFERENCED_RESPONSES } from "../../../src/services/responses/references.ts";
import { appendTranscriptEntry } from "../../../src/services/state/transcript.ts";
import { db } from "../../helpers/db.ts";
import { waitUntil } from "../../helpers/run-connection-fixtures.ts";
import { seedTurn } from "../../helpers/conversation-fixtures.ts";
import { applicationClient, responsesSuite, seedServedAgent } from "../../helpers/responses-api.ts";
import {
  seedAgent,
  seedApiKey,
  seedEndUser,
  seedPublishedVersion,
  seedRun,
  seedSpace,
} from "../../helpers/seed.ts";
import { hang, runEnded, scriptModel } from "../../helpers/scripted-model.ts";

describe("what the Responses API refuses", () => {
  const api = responsesSuite();

  /** The refusal of `request`, final: the client does not send it again, and no run started. */
  async function refusal(request: () => Promise<unknown>) {
    const before = await db.$count(runs);
    api.served.received.length = 0;
    const err = await request().then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    if (!(err instanceof OpenAI.APIError)) throw new Error(`Not refused: ${String(err)}`);
    expect(api.served.received).toHaveLength(1);
    expect(await db.$count(runs)).toBe(before);
    expect(err.requestID).toMatch(/^req_/);
    const { status, code, type, param, message } = err;
    return { status, code, type, param, message };
  }

  const create = (params: Partial<ResponseCreateParamsBase>, client = api.client) =>
    refusal(() =>
      client.responses.create({
        model: api.agent,
        input: "Hi",
        ...params,
      } as ResponseCreateParamsBase),
    );

  describe("in the request", () => {
    it("names every parameter it does not support", async () => {
      expect(await create({ temperature: 0.2, tools: [{ type: "web_search" }] })).toEqual({
        status: 400,
        code: "unsupported_parameter",
        type: "invalid_request_error",
        param: "temperature",
        message: expect.stringMatching(/`temperature`.*`tools`/),
      });
      for (const made_up of [1, null]) {
        expect(await create({ made_up } as ResponseCreateParamsBase)).toMatchObject({
          code: "unsupported_parameter",
          param: "made_up",
        });
      }
    });

    it("takes a parameter that is empty, or says what an agent does anyway", async () => {
      const response = await api.client.responses.create({
        model: api.agent,
        input: "Hi",
        background: null,
        include: [],
        instructions: "",
        max_output_tokens: null,
        metadata: {},
        parallel_tool_calls: true,
        previous_response_id: null,
        reasoning: { effort: null, summary: null },
        service_tier: "auto",
        store: true,
        stream: false,
        text: { format: { type: "text" } },
        tool_choice: "auto",
        tools: [],
        truncation: "auto",
      });
      expect(response.status).toBe("completed");
    });

    const said = (role: "user" | "assistant" | "system", content: string) => ({ role, content });
    const cases: [string, ResponseInput | string, { code: string; param: string }][] = [
      ["no message", [], { code: "invalid_request", param: "input" }],
      [
        "a conversation the assistant ends",
        [said("user", "Hi"), said("assistant", "Hello")],
        { code: "invalid_request", param: "input" },
      ],
      [
        "instructions among the messages",
        [said("system", "Be brief"), said("user", "Hi")],
        { code: "invalid_request", param: "input[0].role" },
      ],
      [
        "an image",
        [
          {
            role: "user",
            content: [
              { type: "input_text", text: "Look" },
              { type: "input_image", detail: "auto", image_url: "https://example.com/a.png" },
            ],
          },
        ],
        { code: "invalid_request", param: "input[0].content[1]" },
      ],
      [
        "a file",
        [{ role: "user", content: [{ type: "input_file", file_id: "file_1" }] }],
        { code: "invalid_request", param: "input[0].content[0]" },
      ],
      [
        "an item that is no message and no trace of one",
        [{ type: "compaction", encrypted_content: "x" }, said("user", "Hi")],
        { code: "invalid_request", param: "input[0]" },
      ],
    ];
    it.each(cases)("%s", async (_, input, expected) => {
      expect(await create({ input })).toMatchObject({ status: 400, ...expected });
    });

    it("a reference to more responses than one request may read", async () => {
      const ended = await Promise.all(
        Array.from({ length: MAX_REFERENCED_RESPONSES + 1 }, () =>
          seedRun({
            packageId: api.agent,
            orgId: api.ctx.orgId,
            spaceId: api.ctx.defaultSpaceId,
            userId: api.ctx.user.id,
            status: "success",
            startedAt: new Date(),
            completedAt: new Date(),
            result: { output: "Hello" },
          }),
        ),
      );
      const input: ResponseInput = [
        ...ended.map(({ id }) => ({ type: "item_reference" as const, id: `msg_${id}` })),
        said("user", "Hi"),
      ];
      expect(await create({ input })).toMatchObject({
        status: 400,
        code: "invalid_request",
        param: `input[${MAX_REFERENCED_RESPONSES}]`,
      });
      // One fewer is read, as what was said before.
      const read = await api.client.responses.create({ model: api.agent, input: input.slice(1) });
      expect(read.status).toBe("completed");
    });

    it("earlier messages beside `previous_response_id`", async () => {
      const first = await api.client.responses.create({ model: api.agent, input: "Hi" });
      const refused = await create({
        previous_response_id: first.id,
        input: [said("user", "Hi"), said("assistant", "Hello"), said("user", "Again")],
      });
      expect(refused).toMatchObject({
        status: 400,
        code: "invalid_request",
        param: "previous_response_id",
      });
    });

    it("an input that is no text and no list, and a body that is no JSON", async () => {
      expect(await create({ input: 3 as unknown as string })).toMatchObject({
        status: 400,
        code: "validation_failed",
        param: "input",
      });
      const key = await seedApiKey({
        orgId: api.ctx.orgId,
        spaceId: api.ctx.defaultSpaceId,
        createdBy: api.ctx.user.id,
        scopes: ["agents:run", "runs:read"],
      });
      const raw = await fetch(`${api.served.baseURL}/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key.rawKey}`, "Content-Type": "application/json" },
        body: "{",
      });
      expect(raw.status).toBe(400);
      expect(raw.headers.get("content-type")).toBe("application/json");
      expect(raw.headers.get("x-should-retry")).toBe("false");
      expect(await raw.json()).toEqual({
        error: {
          message: expect.any(String),
          type: "invalid_request_error",
          param: null,
          code: "invalid_request",
        },
      });
    });
  });

  describe("in the agent", () => {
    it.each(["gpt-5", "@scope", "@scope/name@", "scope/name"])(
      "a model named %p",
      async (model) => {
        expect(await create({ model })).toMatchObject({
          status: 400,
          code: "invalid_request",
          param: "model",
        });
      },
    );

    it("one the space does not hold, whether another space does or none", async () => {
      const elsewhere = await seedSpace({ orgId: api.ctx.orgId, name: "Elsewhere" });
      const agent = await seedServedAgent(api.ctx, "elsewhere", { spaceId: elsewhere.id });
      const hidden = await create({ model: agent });
      const missing = await create({ model: `@${api.ctx.org.slug}/nowhere` });
      expect(hidden).toMatchObject({ status: 404, code: "agent_not_found" });
      expect({ ...hidden, message: hidden.message.replace(agent, "") }).toEqual({
        ...missing,
        message: missing.message.replace(`@${api.ctx.org.slug}/nowhere`, ""),
      });
    });

    it("one that is switched off, or has no such version", async () => {
      const off = `@${api.ctx.org.slug}/off`;
      await seedAgent({
        id: off,
        orgId: api.ctx.orgId,
        homeSpaceId: api.ctx.defaultSpaceId,
        createdBy: api.ctx.user.id,
      });
      await seedPublishedVersion(off, "1.0.0");
      expect(await create({ model: off })).toMatchObject({
        status: 404,
        code: "agent_not_active_in_space",
      });
      expect(await create({ model: `${api.agent}@9.9.9` })).toMatchObject({ status: 404 });
    });

    it("its draft, for a caller who may not write it", async () => {
      expect(await create({ model: `${api.agent}@draft` })).toMatchObject({
        status: 403,
        code: "draft_not_writable",
      });
    });

    const TEXT = { type: "string" };
    const DOC = { ...TEXT, format: "uri", contentMediaType: "application/pdf" };

    /** The refusal of what `input` says, whose `param` is always the parameter of this API it is in. */
    const createOn = async (model: string, input: ResponseInput | string) => {
      const refused = await create({ model, input });
      expect(refused).toMatchObject({ status: 400, param: "input" });
      // The client writes the status first.
      return { code: refused.code, message: refused.message.replace(/^400 /, "") };
    };
    const history: ResponseInput = [
      { role: "user", content: "Hi" },
      { role: "assistant", content: "Hello" },
    ];

    it.each<[string, ResponseInput | string]>([
      ["a text", "Hi"],
      ["a blank text", " "],
      ["a list in JSON", '["rain"]'],
      ["a value in JSON", "null"],
      ["an object cut short", '{"topic":'],
      ["earlier messages", [...history, { role: "user", content: "Again" }]],
    ])("one that takes no message, sent %s: its fields are named", async (_, input) => {
      const silent = await seedServedAgent(api.ctx, "silent", {
        fields: { topic: TEXT, message: TEXT, history: { type: "array" } },
        message: null,
      });
      expect(await createOn(silent, input)).toEqual({
        code: "agent_takes_no_message",
        message:
          `Agent '${silent}' takes no message. It is launched by its parameters, sent in \`input\` ` +
          "as a JSON object: `topic`, `history`, `message`.",
      });
    });

    it("one that takes no message, sent earlier messages before its parameters: those go alone", async () => {
      const silent = await seedServedAgent(api.ctx, "silent", {
        fields: { topic: TEXT },
        message: null,
      });
      const parameters = '{"topic":"rain"}';
      const told: ResponseInput = [...history, { role: "user", content: parameters }];
      expect(await createOn(silent, told)).toEqual({
        code: "agent_takes_no_message",
        message:
          `Agent '${silent}' takes no message, nor the earlier ones sent before its parameters: ` +
          "send the JSON object alone.",
      });
      const response = await api.client.responses.create({ model: silent, input: parameters });
      expect(response.status).toBe("completed");
    });

    it("one that takes no message and no parameter, sent a text, until it is sent `{}`", async () => {
      const mute = await seedServedAgent(api.ctx, "mute", { message: null });
      const { code, message } = await createOn(mute, "Hi");
      expect(code).toBe("agent_takes_no_message");
      expect(message).toEndWith(
        "It has no parameter to send either: launch it with `{}` as `input`.",
      );
      const response = await api.client.responses.create({ model: mute, input: "{}" });
      expect(response.status).toBe("completed");
    });

    it("one whose schema refuses the parameters it is sent, a file among them", async () => {
      const form = await seedServedAgent(api.ctx, "form", {
        input: {
          schema: {
            type: "object",
            properties: { topic: TEXT, count: { type: "number" } },
            required: ["topic"],
          },
        },
        message: null,
      });
      for (const [input, reason] of [
        ["{}", "input.topic"],
        ['{"topic":"rain","count":"many"}', "input.count: must be number"],
      ] as const) {
        const { code, message } = await createOn(form, input);
        expect(code).toBe("validation_failed");
        expect(message).toContain(reason);
      }
      const reader = await seedServedAgent(api.ctx, "reader", {
        fields: { doc: DOC },
        message: null,
      });
      expect(await create({ model: reader, input: '{"doc":"report"}' })).toMatchObject({
        status: 400,
        code: "invalid_request",
        message: expect.stringContaining("must be an 'upload://<id>' URI"),
      });
    });

    it("one that requires a parameter no message can give, by its name and the launch that can", async () => {
      const mixed = await seedServedAgent(api.ctx, "mixed", {
        input: {
          schema: {
            type: "object",
            properties: { topic: TEXT, tone: { ...TEXT, default: "warm" } },
            required: ["topic", "tone"],
          },
        },
        message: {},
      });
      for (const input of ["Hi", '{"topic":"rain"}', " "]) {
        expect(await createOn(mixed, input)).toEqual({
          code: "agent_requires_parameters",
          message:
            `Agent '${mixed}' cannot start on a message alone. It requires \`topic\`, with no default ` +
            "value, which only a launch that takes parameters can give " +
            "(`input` of `POST /api/agents/{scope}/{name}/run`).",
        });
      }
    });

    it("one that requires a file, but for a response that goes on with another", async () => {
      const reader = await seedServedAgent(api.ctx, "reader", {
        input: { schema: { type: "object", properties: { doc: DOC }, required: ["doc"] } },
      });
      expect(await createOn(reader, "Hi")).toEqual({
        code: "agent_requires_parameters",
        message: expect.stringContaining("It requires `doc`, with no default value"),
      });
      const { id: previous_response_id } = await seedTurn(api.ctx, reader);
      const next = { model: reader, input: "Hi", previous_response_id };
      expect((await api.client.responses.create(next)).status).toBe("completed");
    });

    it("one that lacks an integration, which no parameter of the request can give", async () => {
      const id = `@${api.ctx.org.slug}/nowhere`;
      const lacking = await seedServedAgent(api.ctx, "lacking", {
        dependencies: { integrations: { [id]: "^1.0.0" } },
      });
      expect(await create({ model: lacking })).toMatchObject({
        status: 409,
        code: "missing_integration_connection",
        param: null,
        message: expect.stringContaining(`integrations.${id}: `),
      });
    });

    it("one that needs a message, sent a blank one", async () => {
      for (const input of ["", " ", [...history, { role: "user" as const, content: "\n" }]]) {
        expect(await createOn(api.agent, input)).toEqual({
          code: "message_required",
          message: `Agent '${api.agent}' needs a message to start.`,
        });
      }
    });

    it("a message and what was said before it, longer than 256 KiB together", async () => {
      const long = "é".repeat(AGENT_MESSAGE_MAX_BYTES / 2 - 1);
      expect(await createOn(api.agent, `${long}abc`)).toMatchObject({ code: "message_too_large" });
      const told: ResponseInput = [...history, { role: "user", content: long }];
      expect(await createOn(api.agent, told)).toEqual({
        code: "message_too_large",
        message:
          `Agent '${api.agent}' takes a text of 262144 bytes at most in UTF-8, the history reported ` +
          "with it included, where each message counts 64 bytes beside its text.",
      });
      const empty = Array.from({ length: 4096 }, () => ({
        role: "assistant" as const,
        content: "",
      }));
      expect(await createOn(api.agent, [...empty, { role: "user", content: "Hi" }])).toMatchObject({
        code: "message_too_large",
      });
      const alone = await api.client.responses.create({ model: api.agent, input: long });
      expect(alone.status).toBe("completed");
    });
  });

  it("a previous response that is missing, still running, or another agent's", async () => {
    expect(await create({ previous_response_id: "run_missing" })).toMatchObject({
      status: 404,
      code: "not_found",
      message: expect.stringContaining("Run not found"),
    });

    scriptModel((_, signal) => hang(signal));
    const running = await api.client.responses.create({
      model: api.agent,
      input: "Hi",
      background: true,
    });
    expect(await create({ previous_response_id: running.id })).toMatchObject({
      status: 409,
      code: "previous_run_not_finished",
    });
    await api.client.responses.cancel(running.id);

    scriptModel(async () => "Hello there.");
    const other = await seedServedAgent(api.ctx, "other");
    const theirs = await api.client.responses.create({ model: other, input: "Hi" });
    expect(await create({ previous_response_id: theirs.id })).toMatchObject({
      status: 409,
      code: "previous_run_agent_mismatch",
    });
  });

  describe("in the caller", () => {
    it("no key, an unknown one, or one without the permissions", async () => {
      const stranger = new OpenAI({ baseURL: api.served.baseURL, apiKey: "apst_unknown" });
      expect(await create({}, stranger)).toMatchObject({
        status: 401,
        type: "invalid_request_error",
      });
      for (const scopes of [["runs:read"], ["agents:run"]]) {
        const limited = await applicationClient(api.served, api.ctx, { scopes });
        expect(await create({}, limited)).toMatchObject({ status: 403, code: "forbidden" });
      }
      const reader = await applicationClient(api.served, api.ctx, { scopes: ["runs:read"] });
      const run = await api.client.responses.create({ model: api.agent, input: "Hi" });
      expect(await refusal(() => reader.responses.cancel(run.id))).toMatchObject({ status: 403 });
    });

    it("the output of a response it may cancel and not read", async () => {
      scriptModel((_, signal) => hang(signal));
      const { id } = await api.client.responses.create({
        model: api.agent,
        input: "Hi",
        background: true,
      });
      const canceller = await applicationClient(api.served, api.ctx, { scopes: ["runs:cancel"] });
      await waitUntil("the run to start", async () => {
        const [run] = await db.select().from(runs).where(eq(runs.id, id));
        return run?.status === "running";
      });
      await appendTranscriptEntry(
        { orgId: api.ctx.orgId },
        { runId: id },
        { kind: "message", role: "assistant", parts: [{ type: "text", content: "Private." }] },
      );
      expect(await canceller.responses.cancel(id)).toMatchObject({
        id,
        status: "cancelled",
        output: [],
      });
      expect((await api.client.responses.retrieve(id)).output_text).toBe("Private.");
    });

    it("a response it may not see, exactly as one that does not exist", async () => {
      const other = await memberContext(api.ctx, "member", "operator");
      const theirs = await applicationClient(api.served, other);
      const elsewhere = await seedSpace({ orgId: api.ctx.orgId, name: "Elsewhere" });
      const neighbour = await applicationClient(api.served, api.ctx, { spaceId: elsewhere.id });
      const { id, output } = await api.client.responses.create({ model: api.agent, input: "Hi" });
      const referring = (item: string, client = api.client) =>
        create(
          {
            input: [
              { type: "item_reference", id: item },
              { role: "user", content: "Hi" },
            ],
          },
          client,
        );

      const missing = await refusal(() => theirs.responses.retrieve("run_missing"));
      expect(missing).toMatchObject({ status: 404, code: "not_found" });
      for (const item of ["msg_1", "msg_run_missing_1_0", `${output[0]!.id}1`]) {
        expect(await referring(item)).toMatchObject({ status: 404, code: "not_found" });
      }
      for (const client of [theirs, neighbour]) {
        expect(await refusal(() => client.responses.retrieve(id))).toEqual(missing);
        expect(await refusal(() => client.responses.cancel(id))).toEqual(missing);
        expect(await create({ previous_response_id: id }, client)).toMatchObject({ status: 404 });
        expect(await referring(output[0]!.id!, client)).toMatchObject({ status: 404 });
      }
      // The run is its owner's still.
      expect((await api.client.responses.retrieve(id)).id).toBe(id);
    });

    it("a session that names no space, as a session may launch like a key", async () => {
      const session = (headers: Record<string, string>) =>
        fetch(`${api.served.baseURL}/responses`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ model: api.agent, input: "Hi" }),
        });
      const { "X-Space-Id": _space, ...nowhere } = authHeaders(api.ctx);
      const refused = await session(nowhere);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error: { type: "invalid_request_error" } });
      const answered = await session(authHeaders(api.ctx));
      expect(answered.status).toBe(200);
      expect(await answered.json()).toMatchObject({ status: "completed" });
    });

    it("an end user that is not the space's; its own launches for that end user alone", async () => {
      const endUser = await seedEndUser({ orgId: api.ctx.orgId, spaceId: api.ctx.defaultSpaceId });
      const scopes = ["agents:run", "runs:read", "runs:cancel", "end-users:impersonate"];
      const speaking = (id: string) =>
        applicationClient(api.served, api.ctx, {
          scopes,
          defaultHeaders: { "Appstrate-User": id },
        });
      expect((await create({}, await speaking("eu_missing"))).status).toBeGreaterThanOrEqual(400);

      const client = await speaking(endUser.id);
      const { id } = await client.responses.create({ model: api.agent, input: "Hi" });
      expect((await runEnded(id)).endUserId).toBe(endUser.id);
      const another = await seedEndUser({ orgId: api.ctx.orgId, spaceId: api.ctx.defaultSpaceId });
      const stranger = await speaking(another.id);
      expect(await refusal(() => stranger.responses.retrieve(id))).toMatchObject({ status: 404 });
    });
  });

  it("a query a read does not support", async () => {
    const { id } = await api.client.responses.create({ model: api.agent, input: "Hi" });
    expect((await api.client.responses.retrieve(id, { stream: false })).id).toBe(id);
    const refused = await refusal(async () => {
      await api.client.responses.retrieve(id, { stream: true, starting_after: 3 });
    });
    expect(refused).toMatchObject({ code: "unsupported_parameter", param: "stream" });
  });

  it("the twenty-first launch of a minute, this API's and the launch route's together", async () => {
    const key = await seedApiKey({
      orgId: api.ctx.orgId,
      spaceId: api.ctx.defaultSpaceId,
      createdBy: api.ctx.user.id,
      scopes: ["agents:run", "runs:read"],
    });
    const headers = { Authorization: `Bearer ${key.rawKey}`, "Content-Type": "application/json" };
    // Refused for their body, once the limit has counted them.
    for (let i = 0; i < 19; i++) {
      const launched = await fetch(`${api.served.baseURL}/agents/${api.agent}/run`, {
        method: "POST",
        headers,
        body: JSON.stringify({ input: 3 }),
      });
      expect(launched.status).toBe(400);
    }
    const ask = () =>
      fetch(`${api.served.baseURL}/responses`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: api.agent, input: "" }),
      });
    expect((await ask()).status).toBe(400);
    const limited = await ask();
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).not.toBeNull();
    // The one refusal here that passes by itself.
    expect(limited.headers.get("x-should-retry")).toBeNull();
    expect(await limited.json()).toMatchObject({
      error: { type: "rate_limit_error", code: "rate_limited" },
    });
  });

  it("a second launch under one idempotency key: it gives the first response again", async () => {
    const headers = { "Idempotency-Key": crypto.randomUUID() };
    const ask = () => api.client.responses.create({ model: api.agent, input: "Hi" }, { headers });
    const first = await ask();
    const { data: again, response } = await ask().withResponse();
    expect(again).toEqual(first);
    expect(response.headers.get("idempotent-replayed")).toBe("true");
    expect(await db.$count(runs, eq(runs.packageId, api.agent))).toBe(1);
    const changed = api.client.responses.create({ model: api.agent, input: "Bye" }, { headers });
    expect(await changed.catch((err: unknown) => err)).toMatchObject({
      status: 422,
      code: "idempotency_conflict",
    });
  });

  it("a path it does not have, in the same words", async () => {
    const listed = await fetch(`${api.served.baseURL}/responses`, {
      headers: authHeaders(api.ctx),
    });
    expect(listed.status).toBe(404);
    expect(await listed.json()).toMatchObject({ error: { code: "not_found" } });
    const run = await seedRun({
      packageId: api.agent,
      orgId: api.ctx.orgId,
      spaceId: api.ctx.defaultSpaceId,
      userId: api.ctx.user.id,
      status: "success",
    });
    // Its neighbour keeps the platform's own error body.
    const native = await fetch(`${api.served.baseURL}/runs/${run.id}x`, {
      headers: authHeaders(api.ctx),
    });
    expect(native.headers.get("content-type")).toBe("application/problem+json");
  });
});
