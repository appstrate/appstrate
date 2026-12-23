// SPDX-License-Identifier: Apache-2.0

/**
 * The Responses API answered by a saved agent, driven by the official `openai` client over a real
 * socket: create, stream, continue, read and cancel.
 */

import { describe, expect, it } from "bun:test";
import type {
  Response as ApiResponse,
  ResponseInput,
  ResponseStreamEvent,
} from "openai/resources/responses/responses";
import { llmUsage, runs } from "@appstrate/db/schema";
import { db } from "../../helpers/db.ts";
import {
  CONVERSATION_FIELDS,
  gatedAnswer,
  NOTE_TOOL,
  responsesSuite,
  seedServedAgent,
} from "../../helpers/responses-api.ts";
import { waitUntil } from "../../helpers/run-connection-fixtures.ts";
import { hang, runEnded, scriptModel } from "../../helpers/scripted-model.ts";
import { seedPublishedVersion } from "../../helpers/seed.ts";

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

  /** Records a model call of `run` in the usage ledger, as the proxy in front of the model does. */
  async function meter(runId: string) {
    await db.insert(llmUsage).values({
      source: "proxy",
      orgId: api.ctx.orgId,
      runId,
      requestId: crypto.randomUUID(),
      inputTokens: 100,
      cacheReadTokens: 30,
      cacheWriteTokens: 5,
      outputTokens: 12,
    });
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
        await meter((await onlyRun()).id);
        return "Hello there.";
      });

      const response = await api.client.responses.create({ model: api.agent, input: "Say hello" });

      expect(response.output_text).toBe("Hello there.");
      expect(response).toMatchObject({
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

    it("puts the last user messages in `message` and the ones before in `history`, without the tool calls", async () => {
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
          ...(first.output as ResponseInput),
          { type: "function_call", call_id: "c1", name: "look", arguments: "{}" },
          { type: "function_call_output", call_id: "c1", output: "Lyon" },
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
      const running = await api.client.responses.retrieve(created.id);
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

    it("cancels the response, once", async () => {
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
      const again = api.client.responses.cancel(created.id);
      expect(await again.catch((err: unknown) => err)).toMatchObject({
        status: 409,
        code: "not_cancellable",
      });
      expect(api.served.received).toHaveLength(1);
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
});
