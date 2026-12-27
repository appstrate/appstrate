// SPDX-License-Identifier: Apache-2.0

/**
 * The Responses API answered by a saved agent, driven by the official `openai` client over a real
 * socket: create, stream, continue, read and cancel.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import OpenAI from "openai";
import type {
  Response as ApiResponse,
  ResponseInput,
  ResponseStreamEvent,
} from "openai/resources/responses/responses";
import { eq } from "drizzle-orm";
import { createNotifyTriggers } from "@appstrate/db/notify";
import { runs, session } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { completionFrame } from "../../../../../e2e/helpers/completion-stream.ts";
import { authHeaders, memberContext } from "../../helpers/auth.ts";
import { db } from "../../helpers/db.ts";
import { dropNotifyTriggers, notificationsDelivered } from "../../helpers/notify-triggers.ts";
import {
  CONVERSATION_FIELDS,
  gatedAnswer,
  NOTE_TOOL,
  responsesSuite,
  seedServedAgent,
  watchJudgings,
} from "../../helpers/responses-api.ts";
import { waitUntil } from "../../helpers/run-connection-fixtures.ts";
import { hang, runEnded, scriptModel } from "../../helpers/scripted-model.ts";
import { seedApiKey, seedEndUser, seedPublishedVersion } from "../../helpers/seed.ts";
import { MAX_STREAMS_PER_PRINCIPAL } from "../../../src/lib/realtime-limits.ts";

/** A run as it was launched: it may have started by then. */
const LAUNCHED = expect.stringMatching(/^(queued|in_progress)$/);

/** The error of a response its caller may no longer read. */
const ACCESS_ENDED = {
  code: "server_error" as const,
  message: expect.stringContaining("The access this answer was opened with ended"),
};

describe("the Responses API", () => {
  const api = responsesSuite();

  /** Answers the model's requests one after the other, the last one again past the end. */
  function script(...answers: (string | { name: string; arguments: Record<string, unknown> })[]) {
    let request = 0;
    scriptModel(async () => answers[Math.min(request++, answers.length - 1)]!);
  }

  async function collect(stream: AsyncIterable<ResponseStreamEvent>) {
    const events: ResponseStreamEvent[] = [];
    for await (const event of stream) events.push(event);
    return events;
  }

  const onlyRun = async () => (await db.select().from(runs))[0]!;

  const texts = (response: ApiResponse) =>
    response.output.flatMap((item) =>
      item.type === "message" ? item.content.map((part) => "text" in part && part.text) : [],
    );

  describe("creating a response", () => {
    it("runs the agent on the text it is given and answers once the run has ended", async () => {
      const requests: string[] = [];
      scriptModel(async (body) => {
        requests.push(body);
        const end = {
          ...completionFrame({}, "stop"),
          usage: {
            prompt_tokens: 135,
            prompt_tokens_details: { cached_tokens: 30, cache_write_tokens: 5 },
            completion_tokens: 12,
          },
        };
        const frames = [completionFrame({ role: "assistant", content: "Hello there." }), end];
        return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
          headers: { "content-type": "text/event-stream" },
        });
      });

      const response = await api.client.responses.create({ model: api.agent, input: "Say hello" });

      expect(response.output_text).toBe("Hello there.");
      expect(response).toMatchObject({
        _request_id: expect.stringMatching(/^req_/),
        object: "response",
        status: "completed",
        model: `${api.agent}@1.0.0`,
        error: null,
        incomplete_details: null,
        previous_response_id: null,
        background: false,
        // The prompt is counted whole, its cached share apart.
        usage: {
          input_tokens: 135,
          input_tokens_details: { cached_tokens: 30, cache_write_tokens: 5 },
          output_tokens: 12,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 147,
        },
      });
      const run = await onlyRun();
      expect(run).toMatchObject({
        id: response.id,
        packageId: api.agent,
        status: "success",
        input: { message: "Say hello" },
      });
      expect(response.created_at).toBe(Math.floor(run.startedAt.getTime() / 1000));
      expect(response.completed_at).toBe(Math.floor(run.completedAt!.getTime() / 1000));
      // The agent is told who reads its last message.
      expect(requests[0]).toContain("this run was launched by an application");
    });

    it("runs the version the model names", async () => {
      await seedPublishedVersion(api.agent, "2.0.0");
      const named = await api.client.responses.create({ model: `${api.agent}@1.0.0`, input: "Hi" });
      const latest = await api.client.responses.create({ model: api.agent, input: "Hi" });
      expect([named.model, latest.model]).toEqual([`${api.agent}@1.0.0`, `${api.agent}@2.0.0`]);
    });

    /** An agent whose `message_field` is `q`, `field` in its input, beside other fields. */
    const listening = (field: object) =>
      seedServedAgent(api.ctx, "listener", {
        fields: { message: { type: "string" }, q: field, topic: { type: "string" } },
        _meta: { "dev.appstrate/interaction": { message_field: "q" } },
      });

    it.each([
      ["a text, never read as JSON", { type: "string" }, '{"topic":"rain"}', '{"topic":"rain"}'],
      ["a number", { type: "number" }, "42", 42],
      ["a boolean", { type: "boolean" }, "true", true],
    ])("gives the text to the message field, %s", async (_, field, input, taken) => {
      const agent = await listening(field);
      await api.client.responses.create({ model: agent, input });
      expect(await onlyRun()).toMatchObject({ input: { q: taken }, messageField: "q" });
    });

    it("gives a file field the address the text holds, refused as any launch refuses one", async () => {
      const agent = await listening({
        type: "string",
        format: "uri",
        contentMediaType: "application/pdf",
      });
      const refused = await api.client.responses
        .create({ model: agent, input: "not an address" })
        .catch((err: unknown) => err as { status?: number; message?: string });
      expect(refused).toMatchObject({ status: 400, message: expect.stringContaining("q") });
      expect(await db.select().from(runs)).toEqual([]);
    });

    it("records no message field for an agent that names none", async () => {
      const model = await seedServedAgent(api.ctx, "unnamed", { _meta: {} });
      await api.client.responses.create({ model, input: "Hi" });
      expect(await onlyRun()).toMatchObject({ input: { message: "Hi" }, messageField: null });
    });

    it("puts the last user messages in the message field and the ones before in `history`, without the tool calls", async () => {
      const talker = await seedServedAgent(api.ctx, "talker", {
        ...NOTE_TOOL,
        fields: CONVERSATION_FIELDS,
      });
      script({ name: "note", arguments: { content: "A fact" } }, "Hello there.");
      const first = await api.client.responses.create({ model: talker, input: "Which city?" });

      await api.client.responses.create({
        model: talker,
        input: [
          { role: "user", content: "Which city?" },
          { type: "function_call", call_id: "c1", name: "look", arguments: "{}" },
          { type: "function_call_output", call_id: "c1", output: "Lyon" },
          ...(first.output as ResponseInput),
          { role: "user", content: [{ type: "input_text", text: "Lyon." }] },
          { role: "user", content: "And its river?" },
        ],
      });

      const [, second] = await db.select().from(runs).orderBy(runs.startedAt);
      expect(second!.input).toEqual({
        message: "Lyon.\n\nAnd its river?",
        history: [
          { role: "user", text: "Which city?" },
          { role: "assistant", text: "Hello there." },
        ],
      });
    });

    const TEXT = { type: "string" };
    const LIST = { type: "array", items: TEXT };
    const one = (field: object, more: object = {}) => ({
      properties: { q: field },
      required: ["q"],
      ...more,
    });
    type Reading = [
      label: string,
      schema: object | undefined,
      input: ResponseInput | string,
      taken: Record<string, unknown>,
      shown: string,
    ];
    const readings: Reading[] = [
      [
        "a field called `message` among several, which is no message field by its name",
        { properties: { message: TEXT, topic: TEXT } },
        '{"topic":"rain"}',
        { topic: "rain" },
        "**topic** (string, optional):  — `rain`",
      ],
      ["an agent without input", undefined, "Hi", { message: "Hi" }, "**message**: Hi"],
      ["an agent without field", { properties: {} }, "Hi", { message: "Hi" }, "**message**: Hi"],
      [
        "the only required field",
        { properties: { depth: { type: "number" }, question: TEXT }, required: ["question"] },
        "Why?",
        { question: "Why?" },
        "**question** (string, required):  — `Why?`",
      ],
      [
        "the only field, optional",
        { properties: { question: TEXT } },
        "Why?",
        { question: "Why?" },
        "**question** (string, optional):  — `Why?`",
      ],
      [
        "several required fields, one with a default",
        {
          properties: { topic: TEXT, tone: { ...TEXT, default: "warm" }, depth: TEXT },
          required: ["topic", "tone"],
        },
        '{"topic":"rain","depth":"full"}',
        { topic: "rain", tone: "warm", depth: "full" },
        "**depth** (string, optional):  — `full`",
      ],
      [
        "several optional fields",
        { properties: { topic: TEXT, tone: TEXT } },
        '{"tone":"cold"}',
        { tone: "cold" },
        "**tone** (string, optional):  — `cold`",
      ],
      [
        "the only required field beside `history`",
        {
          properties: { history: CONVERSATION_FIELDS.history, question: TEXT, tone: TEXT },
          required: ["history", "question"],
        },
        [
          { role: "user", content: "Hi" },
          { role: "assistant", content: "Hello" },
          { role: "user", content: "Why?" },
        ],
        {
          question: "Why?",
          history: [
            { role: "user", text: "Hi" },
            { role: "assistant", text: "Hello" },
          ],
        },
        "**question** (string, required):  — `Why?`",
      ],
      [
        "the only field beside `history`, with no earlier message",
        { properties: { history: CONVERSATION_FIELDS.history, question: TEXT } },
        "Why?",
        { question: "Why?" },
        "**question** (string, optional):  — `Why?`",
      ],
      [
        "the only required field, which `properties` do not list",
        { properties: {}, required: ["topic"] },
        "rain",
        { topic: "rain" },
        "**topic**: rain",
      ],
      [
        "several required fields, one of which `properties` do not list",
        { properties: { q: TEXT }, required: ["q", "extra"] },
        '{"q":"rain","extra":"warm"}',
        { q: "rain", extra: "warm" },
        "**q** (string, required):  — `rain`",
      ],
      [
        "several fields and no other, without the `__proto__` a launch drops",
        { properties: { topic: TEXT, tone: TEXT }, additionalProperties: false },
        '{"topic":"rain","__proto__":{"tone":"warm"}}',
        { topic: "rain" },
        "**topic** (string, optional):  — `rain`",
      ],
      ["a number", one({ type: "number" }), "42", { q: 42 }, "`42`"],
      ["a number, a text when no JSON", one({ type: "number" }), "007", { q: "007" }, "`007`"],
      ["a boolean", one({ type: "boolean" }), "true", { q: true }, "`true`"],
      ["a list", one(LIST), '["a","b"]', { q: ["a", "b"] }, '`["a","b"]`'],
      ["an object", one({ type: "object" }), '{"a":1}', { q: { a: 1 } }, '`{"a":1}`'],
      [
        "a list whose JSON escapes a NUL, replaced",
        one(LIST),
        '["a\\u0000b"]',
        { q: ["a\uFFFDb"] },
        '`["a\uFFFDb"]`',
      ],
      [
        "several fields, one whose JSON escapes a NUL, replaced",
        { properties: { topic: TEXT, tone: TEXT } },
        '{"topic":"a\\u0000b"}',
        { topic: "a\uFFFDb" },
        "**topic** (string, optional):  — `a\uFFFDb`",
      ],
      ["one value of a set", one({ enum: [1, 2] }), "2", { q: 2 }, "`2`"],
      ["a text that reads as JSON", one(TEXT), "[1]", { q: "[1]" }, "`[1]`"],
      ["a text or null", one({ type: ["string", "null"] }), "null", { q: "null" }, "`null`"],
      [
        "a number or a text",
        one({ anyOf: [{ type: "number" }, TEXT] }),
        "1.50",
        { q: "1.50" },
        "`1.50`",
      ],
      [
        "an address or a list of them",
        one({ anyOf: [{ ...TEXT, format: "uri" }, LIST] }),
        '["https://example.com"]',
        { q: ["https://example.com"] },
        '`["https://example.com"]`',
      ],
      [
        "a type defined elsewhere",
        one({ $ref: "#/$defs/tags" }, { $defs: { tags: LIST } }),
        '["a"]',
        { q: ["a"] },
        '`["a"]`',
      ],
    ];
    it.each(readings)("gives the text to %s", async (_, schema, input, taken, shown) => {
      const agent = await seedServedAgent(api.ctx, "reader", {
        input: schema && { schema: { type: "object", ...schema } },
      });
      const requests: string[] = [];
      scriptModel(async (body) => {
        requests.push(body);
        return "Hello there.";
      });

      await api.client.responses.create({ model: agent, input });

      expect((await onlyRun()).input).toEqual(taken);
      const { messages } = JSON.parse(requests[0]!) as { messages: { content: unknown }[] };
      expect(JSON.stringify(messages.at(-1)!.content)).toContain(
        JSON.stringify(shown).slice(1, -1),
      );
    });

    it("reads an item sent by its id as the item itself", async () => {
      const talker = await seedServedAgent(api.ctx, "talker", {
        ...NOTE_TOOL,
        fields: CONVERSATION_FIELDS,
        output: { schema: { type: "object", properties: { city: { type: "string" } } } },
      });
      script(
        { name: "note", arguments: { content: "A fact" } },
        { name: "output", arguments: { data: { city: "Lyon" } } },
        "Delivered.",
      );
      const first = await api.client.responses.create({ model: talker, input: "Which city?" });
      expect(first.output.map(({ type }) => type)).toContain("mcp_call");

      await api.client.responses.create({
        model: talker,
        input: [
          { role: "user", content: "Which city?" },
          ...first.output.map(({ id }) => ({ type: "item_reference" as const, id: id! })),
          { role: "user", content: "And its river?" },
        ],
      });

      const [, second] = await db.select().from(runs).orderBy(runs.startedAt);
      expect(second!.input).toEqual({
        message: "And its river?",
        history: [
          { role: "user", text: "Which city?" },
          ...texts(first).map((text) => ({ role: "assistant", text })),
        ],
      });
      expect(texts(first)).toContain('{"city":"Lyon"}');
    });

    it("gives the output of an agent that declares one as its last message, in JSON", async () => {
      const typed = await seedServedAgent(api.ctx, "typed", {
        output: { schema: { type: "object", properties: { n: { type: "number" } } } },
      });
      script({ name: "output", arguments: { data: { n: 1 } } }, "Delivered.");

      const events = await collect(
        await api.client.responses.create({ model: typed, input: "Count", stream: true }),
      );

      const last = events.at(-1)!;
      if (last.type !== "response.completed") throw new Error(last.type);
      expect(last.response.output.at(-1)).toMatchObject({
        type: "message",
        content: [{ type: "output_text", text: '{"n":1}' }],
      });
      const done = events.flatMap((event) =>
        event.type === "response.output_item.done" ? [event.item] : [],
      );
      expect(done).toEqual(last.response.output);
      const { output_text: _text, ...read } = await api.client.responses.retrieve(last.response.id);
      expect(read.output).toEqual(last.response.output);
    });
  });

  describe("streaming a response", () => {
    it("sends the text as the model writes it, then the response a later read gives", async () => {
      const answer = gatedAnswer();
      scriptModel(async () => answer.response);
      const stream = await api.client.responses.create({
        model: api.agent,
        input: "Hi",
        stream: true,
      });
      const events: ResponseStreamEvent[] = [];
      let text = "";
      for await (const event of stream) {
        events.push(event);
        if (event.type === "response.created") answer.write("Hel");
        if (event.type !== "response.output_text.delta") continue;
        text += event.delta;
        if (text === "Hel") answer.write("lo");
        if (text === "Hello") answer.end();
      }

      expect(text).toBe("Hello");
      expect(events.map((event) => event.type)).toEqual([
        "response.created",
        "response.in_progress",
        "response.output_item.added",
        "response.content_part.added",
        "response.output_text.delta",
        "response.output_text.delta",
        "response.output_text.done",
        "response.content_part.done",
        "response.output_item.done",
        "response.completed",
      ]);
      expect(events.map((event) => event.sequence_number)).toEqual(events.map((_, i) => i));
      const last = events.at(-1)!;
      if (last.type !== "response.completed") throw new Error(last.type);
      const read = await api.client.responses.retrieve(last.response.id);
      const { background: _background, ...sent } = last.response;
      expect(read).toEqual({ ...sent, output_text: "Hello" });
    });

    it("gives the client's own stream helper its tool calls and its final response", async () => {
      script({ name: "note", arguments: { content: "A fact" } }, "Noted.");
      const types = new Set<string>();
      const stream = api.client.responses.stream({ model: api.agent, input: "Remember this" });
      for await (const event of stream) types.add(event.type);
      const response = await stream.finalResponse();

      expect(response.output_text).toBe("Noted.");
      expect(response.output).toEqual([
        expect.objectContaining({
          type: "mcp_call",
          server_label: "appstrate_platform",
          name: "note",
          arguments: '{"content":"A fact"}',
          status: "completed",
          error: null,
        }),
        expect.objectContaining({ type: "message", status: "completed" }),
      ]);
      expect([...types]).toContain("response.mcp_call.completed");
      expect(await api.client.responses.retrieve(response.id)).toMatchObject({
        output: response.output.map(({ id, type }) => ({ id, type })),
      });
    });

    it("gives a long answer whole, in the pieces, at their end and in a later read", async () => {
      // As long as a model writes in one message, and more than a reader is served of a tool result.
      const pieces = ["Début. ", "é".repeat(60_000), "x".repeat(60_000), " Fin."];
      const answer = gatedAnswer();
      scriptModel(async () => answer.response);
      const stream = await api.client.responses.create({
        model: api.agent,
        input: "Hi",
        stream: true,
      });
      for (const piece of pieces) answer.write(piece);
      answer.end();
      const events = await collect(stream);

      const whole = pieces.join("");
      const sent = events.flatMap((event) =>
        event.type === "response.output_text.delta" ? [event.delta] : [],
      );
      expect(sent.join("") === whole).toBe(true);
      const done = events.find((event) => event.type === "response.output_text.done");
      expect(done?.text === whole).toBe(true);
      const last = events.at(-1)!;
      if (last.type !== "response.completed") throw new Error(last.type);
      expect(texts(last.response)[0] === whole).toBe(true);
      const read = await api.client.responses.retrieve(last.response.id);
      expect(read.output_text === whole).toBe(true);
    });

    it("gives a request that joins it half way what was said before, once", async () => {
      const answer = gatedAnswer();
      scriptModel(async () => answer.response);
      const headers = { "Idempotency-Key": crypto.randomUUID() };
      const ask = () =>
        api.client.responses.create({ model: api.agent, input: "Hi", stream: true }, { headers });
      const textOf = async (
        stream: Awaited<ReturnType<typeof ask>>,
        onText: (text: string) => void,
      ) => {
        let text = "";
        for await (const event of stream) {
          if (event.type === "response.created") onText(text);
          if (event.type === "response.output_text.delta") onText((text += event.delta));
        }
        return text;
      };

      const half = Promise.withResolvers<void>();
      const first = textOf(await ask(), (text) => {
        if (text === "") answer.write("Hello ");
        if (text === "Hello ") half.resolve();
      });
      await half.promise;
      const second = textOf(await ask(), (text) => {
        if (text === "Hello ") {
          answer.write("there.");
          answer.end();
        }
      });
      expect(await second).toBe("Hello there.");
      expect(await first).toBe("Hello there.");
      // Once more after the end, from what is stored alone.
      expect(await textOf(await ask(), () => {})).toBe("Hello there.");
      expect(await db.$count(runs)).toBe(1);
    });

    it("has every event under the name its data carries", async () => {
      const raw = await api.client.responses
        .create({ model: api.agent, input: "Hi", stream: true })
        .asResponse();
      expect(raw.status).toBe(200);
      expect(raw.headers.get("content-type")).toBe("text/event-stream");
      const frames = (await raw.text()).split("\n\n").filter((frame) => frame.startsWith("event:"));
      expect(frames.length).toBeGreaterThan(5);
      for (const frame of frames) {
        const [name, data] = frame.split("\n");
        const { type } = JSON.parse(data!.slice("data: ".length)) as { type: string };
        expect(name).toBe(`event: ${type}`);
      }
    });
  });

  it("continues a response with `previous_response_id`", async () => {
    const first = await api.client.responses.create({ model: api.agent, input: "Hi" });
    const second = await api.client.responses.create({
      model: api.agent,
      input: [{ role: "user", content: "Again" }],
      previous_response_id: first.id,
    });
    expect(second).toMatchObject({ status: "completed", previous_response_id: first.id });
    const [, run] = await db.select().from(runs).orderBy(runs.startedAt);
    expect(run).toMatchObject({ previousRunId: first.id, input: { message: "Again" } });
  });

  describe("in the background", () => {
    it("answers at once, then serves the response in progress and the one that ended", async () => {
      const answer = gatedAnswer();
      let asked = 0;
      scriptModel(async () => {
        asked += 1;
        return asked === 1 ? { name: "note", arguments: { content: "A fact" } } : answer.response;
      });
      const created = await api.client.responses.create({
        model: api.agent,
        input: "Hi",
        background: true,
      });
      expect(created).toMatchObject({ background: true, output: [], usage: null });
      expect(["queued", "in_progress"]).toContain(created.status!);

      await waitUntil("the second model request", () => asked === 2);
      // The loop does not wait for its steps to be stored: the request may be sent before the call is.
      let running = created;
      await waitUntil("the call in the response", async () => {
        running = await api.client.responses.retrieve(created.id);
        return running.output.some(
          (item) => item.type === "mcp_call" && item.status === "completed",
        );
      });
      expect(running).toMatchObject({
        id: created.id,
        status: "in_progress",
        output: [{ type: "mcp_call", status: "completed" }],
      });
      expect(running.output).toHaveLength(1);

      answer.write("Done.");
      answer.end();
      await runEnded(created.id);
      const ended = await api.client.responses.retrieve(created.id);
      expect(ended).toMatchObject({ status: "completed", output_text: "Done." });
      expect(ended.output[0]).toEqual(running.output[0]!);
    });

    it("cancels the response, and gives one that ended as it ended", async () => {
      scriptModel((_, signal) => hang(signal));
      const created = await api.client.responses.create({
        model: api.agent,
        input: "Hi",
        background: true,
      });
      const cancelled = await api.client.responses.cancel(created.id);
      expect(cancelled).toMatchObject({ id: created.id, status: "cancelled", error: null });
      expect((await runEnded(created.id)).status).toBe("cancelled");
      api.served.received.length = 0;
      expect(await api.client.responses.cancel(created.id)).toEqual(cancelled);
      expect(api.served.received).toHaveLength(1);

      scriptModel(() => Promise.resolve("Done."));
      const done = await api.client.responses.create({ model: api.agent, input: "Hi" });
      const { status, output } = await api.client.responses.cancel(done.id);
      expect({ status, output }).toEqual({ status: "completed", output: done.output });
    });
  });

  describe("a run that does not succeed", () => {
    it("is a failed response, with the platform's own words", async () => {
      scriptModel(async () =>
        Response.json({ error: { message: "This model is retired" } }, { status: 400 }),
      );
      const response = await api.client.responses.create({ model: api.agent, input: "Hi" });
      const { error } = await onlyRun();
      expect(response).toMatchObject({ status: "failed", error: { code: "server_error" } });
      expect(response.error!.message).toContain(error!);
    });

    it("ends the client's stream helper with the failed response", async () => {
      scriptModel(async () => Response.json({ error: { message: "Retired" } }, { status: 400 }));
      const stream = api.client.responses.stream({ model: api.agent, input: "Hi" });
      const types: string[] = [];
      for await (const event of stream) types.push(event.type);
      expect(types.at(-1)).toBe("response.failed");
      expect(await stream.finalResponse()).toMatchObject({ status: "failed" });
    });

    it("is a failed response when it outlasts its time, with what it had written", async () => {
      const slow = await seedServedAgent(api.ctx, "slow", { ...NOTE_TOOL, timeout: 1 });
      let asked = 0;
      scriptModel((_, signal) =>
        asked++ === 0
          ? Promise.resolve({ name: "note", arguments: { content: "A fact" } })
          : hang(signal),
      );
      const response = await api.client.responses.create({ model: slow, input: "Hi" });
      expect((await onlyRun()).status).toBe("timeout");
      expect(response).toMatchObject({
        status: "failed",
        error: { code: "server_error", message: expect.stringContaining("timeout") },
        output: [{ type: "mcp_call", status: "completed" }],
      });
    });

    it("ends the stream when it is cancelled elsewhere", async () => {
      const answer = gatedAnswer();
      scriptModel(async () => answer.response);
      const stream = api.client.responses.stream({ model: api.agent, input: "Hi" });
      const events: ResponseStreamEvent[] = [];
      for await (const event of stream) {
        events.push(event);
        if (event.type === "response.created") answer.write("Hel");
        if (event.type === "response.output_text.delta") {
          await api.client.responses.cancel((await onlyRun()).id);
        }
      }
      const last = events.at(-1)!;
      if (last.type !== "response.incomplete") throw new Error(last.type);
      expect(last.response).toMatchObject({ status: "cancelled", error: null });
      const read = await api.client.responses.retrieve(last.response.id);
      expect(read.output).toEqual(last.response.output);
      expect(texts(read).every((text) => text === "Hel")).toBe(true);
    });
  });

  describe("while its answer is held", () => {
    const app = getTestApp();

    beforeAll(() => createNotifyTriggers(db));
    afterAll(() => dropNotifyTriggers());
    // The fixture's own changes must not end the answers under test.
    beforeEach(notificationsDelivered);

    /** An application whose key a colleague of `api.ctx`'s user made. */
    async function application() {
      const creator = await memberContext(api.ctx, "admin");
      const key = await seedApiKey({
        orgId: api.ctx.orgId,
        spaceId: api.ctx.defaultSpaceId,
        createdBy: creator.user.id,
        scopes: ["agents:run", "runs:read"],
      });
      await notificationsDelivered();
      return {
        creatorId: creator.user.id,
        key,
        client: new OpenAI({ baseURL: api.served.baseURL, apiKey: key.rawKey, maxRetries: 0 }),
      };
    }
    type Application = Awaited<ReturnType<typeof application>>;

    async function manage(method: string, path: string, body?: unknown) {
      const res = await app.request(path, {
        method,
        headers: { ...authHeaders(api.ctx), "Content-Type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.ok).toBe(true);
    }
    const memberPath = ({ creatorId }: Application) =>
      `/api/orgs/${api.ctx.orgId}/members/${creatorId}`;
    const revokeKey = ({ key }: Application) => manage("DELETE", `/api/api-keys/${key.id}`);
    const removeCreator = (held: Application) => manage("DELETE", memberPath(held));
    const setRole = (held: Application, role: "member" | "guest") =>
      manage("PUT", memberPath(held), { role });
    const createSpace = () =>
      manage("POST", "/api/spaces", { name: `Elsewhere ${crypto.randomUUID().slice(0, 8)}` });

    /** A model that writes "Hel" at once and the rest when told to. */
    function modelThatStays() {
      const answer = gatedAnswer();
      const asked = Promise.withResolvers<void>();
      scriptModel(async () => {
        asked.resolve();
        answer.write("Hel");
        return answer.response;
      });
      const end = () => {
        answer.write("lo");
        answer.end();
      };
      const finish = async () => {
        end();
        return runEnded((await onlyRun()).id);
      };
      return { asked: asked.promise, end, finish };
    }

    /** The text a stream gave, and what ended it if no last event did. `onText`: at its first piece. */
    async function readStream(
      stream: AsyncIterable<ResponseStreamEvent>,
      onText: () => unknown = () => {},
    ) {
      let text = "";
      try {
        for await (const event of stream) {
          if (event.type !== "response.output_text.delta") continue;
          text += event.delta;
          if (text === event.delta) await onText();
        }
      } catch (err) {
        return { text, error: err as Error };
      }
      return { text };
    }

    const ask = ({ client }: Application) =>
      client.responses.create({ model: api.agent, input: "Hi" });
    const askStream = ({ client }: Application) =>
      client.responses.create({ model: api.agent, input: "Hi", stream: true });

    describe("a change that may have moved its caller's access", () => {
      const changes: [string, (held: Application) => Promise<void>][] = [
        ["another space is created", createSpace],
        ["its key's creator changes role", (held) => setRole(held, "member")],
      ];

      it.each(changes)("lets a streamed answer go on, once %s", async (_, change) => {
        const model = modelThatStays();
        const held = await application();
        using judgings = watchJudgings();
        const read = await readStream(await askStream(held), async () => {
          await change(held);
          await waitUntil("a judging", () => judgings.answered() > 0);
          model.end();
        });
        expect(read).toEqual({ text: "Hello" });
      });

      it.each(changes)("lets an awaited answer go on, once %s", async (_, change) => {
        const model = modelThatStays();
        const held = await application();
        using judgings = watchJudgings();
        const waiting = ask(held);
        await model.asked;
        await change(held);
        await waitUntil("a judging", () => judgings.answered() > 0);
        model.end();
        expect(await waiting).toMatchObject({ status: "completed", output_text: "Hello" });
      });

      it("lets the answer go on when its caller has no read left in their rate limit", async () => {
        const model = modelThatStays();
        const held = await application();
        const waiting = ask(held);
        await model.asked;
        const { id } = await onlyRun();
        const read = () =>
          app.request(`/api/responses/${id}`, {
            headers: { Authorization: `Bearer ${held.key.rawKey}` },
          });
        while ((await read()).status !== 429);
        using judgings = watchJudgings();
        await createSpace();
        await waitUntil("a judging", () => judgings.answered() > 0);
        model.end();
        expect(await waiting).toMatchObject({ status: "completed" });
      }, 15_000);

      it("has its caller judged once more for all that happens while they are judged", async () => {
        const model = modelThatStays();
        const held = await application();
        const judged = Promise.withResolvers<void>();
        const changed = Promise.withResolvers<void>();
        using judgings = watchJudgings(async (judge) => {
          const verdict = await judge();
          judged.resolve();
          await changed.promise;
          return verdict;
        });
        const waiting = ask(held);
        await model.asked;
        await createSpace();
        await judged.promise;
        await createSpace();
        await createSpace();
        await revokeKey(held);
        await notificationsDelivered();
        changed.resolve();
        expect(await waiting).toMatchObject({ error: ACCESS_ENDED });
        expect(judgings.made()).toBe(2);
        expect(await model.finish()).toMatchObject({ status: "success" });
      });

      it("ends the answer when its caller could not be judged", async () => {
        const model = modelThatStays();
        const held = await application();
        using _judgings = watchJudgings(async () => new Response("{}", { status: 500 }));
        const waiting = ask(held);
        await model.asked;
        await createSpace();
        expect(await waiting).toMatchObject({
          status: LAUNCHED,
          error: { code: "server_error", message: expect.stringContaining("could not be read") },
        });
        expect(await model.finish()).toMatchObject({ status: "success" });
      });
    });

    describe("an answer that is over is judged no more", () => {
      const settled = async (judgings: { made(): number }, count: number) => {
        await createSpace();
        await notificationsDelivered();
        expect(judgings.made()).toBe(count);
      };

      it("once it ended", async () => {
        const held = await application();
        using judgings = watchJudgings();
        expect(await ask(held)).toMatchObject({ status: "completed" });
        expect(await readStream(await askStream(held))).toEqual({ text: "Hello there." });
        await settled(judgings, 0);
      });

      const ways: [string, string, (end: () => void, leave: () => void) => void][] = [
        ["ended", "success", (end) => end()],
        ["was left by its client", "cancelled", (_, leave) => leave()],
      ];
      it.each(ways)("when it %s while it was judged", async (_, status, over) => {
        const model = modelThatStays();
        const held = await application();
        const judged = Promise.withResolvers<void>();
        const ended = Promise.withResolvers<void>();
        using judgings = watchJudgings(async (judge) => {
          const verdict = await judge();
          judged.resolve();
          await ended.promise;
          return verdict;
        });
        const stream = await askStream(held);
        const read = await readStream(stream, async () => {
          await createSpace();
          await judged.promise;
          over(model.end, () => stream.controller.abort());
        });
        expect(read.error).toBeUndefined();
        expect(await runEnded((await onlyRun()).id)).toMatchObject({ status });
        ended.resolve();
        await waitUntil("the judging", () => judgings.answered() === 1);
        await settled(judgings, 1);
      });
    });

    describe("an access that is withdrawn ends the answer and leaves the run", () => {
      const withdrawals: [string, (held: Application) => Promise<void>][] = [
        ["its key is revoked", revokeKey],
        ["its key's creator leaves the organization", removeCreator],
        ["its key's creator is left no role in its space", (held) => setRole(held, "guest")],
      ];

      it.each(withdrawals)("streamed, once %s", async (_, withdraw) => {
        const model = modelThatStays();
        const held = await application();
        const stream = await held.client.responses.create({
          model: api.agent,
          input: "Hi",
          stream: true,
        });
        const read = await readStream(stream, () => withdraw(held));
        const { id } = await onlyRun();
        expect(read).toMatchObject({
          text: "Hel",
          error: { message: expect.stringContaining(id) },
        });

        expect(await model.finish()).toMatchObject({ status: "success" });
        const later = await app.request(`/api/responses/${id}`, { headers: authHeaders(api.ctx) });
        expect(texts((await later.json()) as ApiResponse)).toEqual(["Hello"]);
      });

      it.each(withdrawals)("waited for, once %s", async (_, withdraw) => {
        const model = modelThatStays();
        const held = await application();
        const waiting = held.client.responses.create({ model: api.agent, input: "Hi" });
        await model.asked;
        await withdraw(held);
        const { id } = await onlyRun();
        expect(await waiting).toMatchObject({ id, status: LAUNCHED, error: ACCESS_ENDED });

        expect(await model.finish()).toMatchObject({ status: "success" });
      });

      it("for an end user, once the key that acts for them is revoked", async () => {
        const model = modelThatStays();
        const held = await application();
        const endUser = await seedEndUser({
          orgId: api.ctx.orgId,
          spaceId: api.ctx.defaultSpaceId,
        });
        const waiting = held.client.responses.create(
          { model: api.agent, input: "Hi" },
          { headers: { "Appstrate-User": endUser.id } },
        );
        await model.asked;
        await revokeKey(held);
        expect(await waiting).toMatchObject({ error: ACCESS_ENDED });
        expect(await model.finish()).toMatchObject({ status: "success", endUserId: endUser.id });
      });

      it("once its session signs out", async () => {
        const model = modelThatStays();
        const waiting = fetch(`${api.served.baseURL}/responses`, {
          method: "POST",
          headers: { ...authHeaders(api.ctx), "Content-Type": "application/json" },
          body: JSON.stringify({ model: api.agent, input: "Hi" }),
        });
        await model.asked;
        await db.delete(session).where(eq(session.userId, api.ctx.user.id));
        expect(await (await waiting).json()).toMatchObject({ error: ACCESS_ENDED });
        expect(await model.finish()).toMatchObject({ status: "success" });
      });

      it("as soon as it opens, when that happened after the key was read", async () => {
        const model = modelThatStays();
        const held = await application();
        const reading = Promise.withResolvers<void>();
        const withdrawn = Promise.withResolvers<void>();
        // The body is asked for behind the authentication.
        const body = new ReadableStream<Uint8Array>(
          {
            pull: async (controller) => {
              reading.resolve();
              await withdrawn.promise;
              const request = { model: api.agent, input: "Hi", stream: true };
              controller.enqueue(new TextEncoder().encode(JSON.stringify(request)));
              controller.close();
            },
          },
          { highWaterMark: 0 },
        );
        const answering = app.request("/api/responses", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${held.key.rawKey}`,
            "Content-Type": "application/json",
          },
          body,
        });
        await reading.promise;
        await revokeKey(held);
        await notificationsDelivered();
        withdrawn.resolve();
        const frames = (await (await answering).text()).split("\n\n").filter(Boolean);
        expect(frames).toEqual([expect.stringContaining("event: error")]);
        await model.asked;
        expect(await model.finish()).toMatchObject({ status: "success" });
      });

      it("and not once a colleague's is", async () => {
        const model = modelThatStays();
        const [held, other] = [await application(), await application()];
        const stream = await held.client.responses.create({
          model: api.agent,
          input: "Hi",
          stream: true,
        });
        const reading = readStream(stream);
        await model.asked;
        await revokeKey(other);
        await removeCreator(other);
        await notificationsDelivered();
        await model.finish();
        expect(await reading).toEqual({ text: "Hello" });
      });
    });

    describe("the answers and realtime streams one key holds", () => {
      const realtime = (key: string) => app.request(`/api/realtime/runs?token=${key}`);

      /** Every slot of the key but `left`, held by realtime streams until the test ends. */
      async function fill({ key }: Application, left: number) {
        const open: Response[] = [];
        while (open.length < MAX_STREAMS_PER_PRINCIPAL - left)
          open.push(await realtime(key.rawKey));
        expect(open.every((res) => res.status === 200)).toBe(true);
        const leave = () => open.pop()!.body!.cancel();
        return {
          leave,
          [Symbol.asyncDispose]: async () => {
            while (open.length > 0) await leave();
          },
        };
      }

      async function hasSlot({ key }: Application) {
        const res = await realtime(key.rawKey);
        await res.body!.cancel();
        return res.status === 200;
      }

      it.each([true, false])(
        "refuses one more before its launch, and keeps its idempotency key (stream: %p)",
        async (stream) => {
          const held = await application();
          await using slots = await fill(held, 0);
          const headers = { "Idempotency-Key": crypto.randomUUID() };
          const ask = () =>
            held.client.responses
              .create({ model: api.agent, input: "Hi", stream }, { headers })
              .asResponse();
          const refusal = (await ask().catch((err: unknown) => err)) as InstanceType<
            typeof OpenAI.APIError
          >;
          expect(refusal).toMatchObject({
            status: 429,
            type: "rate_limit_error",
            code: "too_many_streams",
          });
          expect(refusal.headers!.get("retry-after")).toBe("30");
          expect(refusal.headers!.get("x-should-retry")).toBeNull();
          expect(await db.$count(runs)).toBe(0);

          const background = await held.client.responses.create({
            model: api.agent,
            input: "Hi",
            background: true,
          });
          expect(background.background).toBe(true);

          await slots.leave();
          await waitUntil("a slot", () => hasSlot(held));
          expect(await (await ask()).text()).toContain("Hello there.");
          expect(await db.$count(runs)).toBe(2);
        },
      );

      const ask = { input: "Hi", stream: true } as const;
      const waysOut: [string, (held: Application) => Promise<unknown>][] = [
        [
          "ended",
          async ({ client }) =>
            collect(await client.responses.create({ ...ask, model: api.agent })),
        ],
        [
          "was left by its client",
          async (held) => {
            const { asked } = modelThatStays();
            const stream = await held.client.responses.create({ ...ask, model: api.agent });
            await asked;
            expect(await hasSlot(held)).toBe(false);
            stream.controller.abort();
          },
        ],
        [
          "was closed by a change of its access",
          async (held) => {
            const { finish } = modelThatStays();
            const stream = await held.client.responses.create({ ...ask, model: api.agent });
            const { error } = await readStream(stream, async () => {
              expect(await hasSlot(held)).toBe(false);
              await setRole(held, "guest");
            });
            expect(error).toBeInstanceOf(Error);
            await finish();
            // A slot is asked for below with an access the key has again.
            await setRole(held, "member");
          },
        ],
        [
          "was refused its launch",
          async ({ client }) => {
            const refused = client.responses.create({
              ...ask,
              model: api.agent,
              previous_response_id: "run_missing",
            });
            expect(await refused.catch((err: unknown) => err)).toMatchObject({ status: 404 });
          },
        ],
        [
          "failed",
          async ({ client }) => {
            const { end } = modelThatStays();
            const stream = await client.responses.create({ ...ask, model: api.agent });
            const { error } = await readStream(stream, () => db.delete(runs));
            end();
            expect(error).toBeInstanceOf(Error);
          },
        ],
      ];
      it.each(waysOut)("give back the slot of an answer that %s", async (_, leave) => {
        const held = await application();
        await using _slots = await fill(held, 1);
        await leave(held);
        await waitUntil("a slot", () => hasSlot(held));
      });
    });
  });
});
