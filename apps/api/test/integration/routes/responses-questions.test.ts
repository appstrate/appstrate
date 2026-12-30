// SPDX-License-Identifier: Apache-2.0

/**
 * An agent that asks a question on the Responses API, driven by the official client: the question is
 * a call the application answers, beside those of its own tools.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import OpenAI from "openai";
import type {
  FunctionTool,
  Response as ApiResponse,
  ResponseCreateParamsNonStreaming,
  ResponseInputItem,
  ResponseStreamEvent,
} from "openai/resources/responses/responses";
import { eq } from "drizzle-orm";
import { PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import { QUESTION_REPLY_FORMS } from "@appstrate/core/question";
import { runs } from "@appstrate/db/schema";
import { openingAnswer } from "../../../src/services/run-opening.ts";
import { getTestApp } from "../../helpers/app.ts";
import { authHeaders, memberContext } from "../../helpers/auth.ts";
import { db } from "../../helpers/db.ts";
import { responsesSuite, seedServedAgent } from "../../helpers/responses-api.ts";
import { created, postJson, runEnded, scriptModel } from "../../helpers/scripted-model.ts";
import {
  sentMessages,
  wireResponse,
  type WireAnswer,
} from "../../../../../packages/runner-pi/test/wire-answers.ts";

const PAINT: FunctionTool = {
  type: "function",
  name: "paint",
  description: "Paints the wall.",
  parameters: { type: "object", properties: {} },
  strict: false,
};
const COUNTRY = { question: "Which country?", choices: [{ label: "France" }, { label: "Canada" }] };
const asks = (...questions: object[]) => ({
  id: "call_q",
  name: "ask_user",
  arguments: { questions },
});
const paints = { id: "call_p", name: PAINT.name, arguments: {} };
const output = (call_id: string, given: unknown): ResponseInputItem => ({
  type: "function_call_output",
  call_id,
  output: typeof given === "string" ? given : JSON.stringify(given),
});
const says = (content: string): ResponseInputItem => ({ role: "user", content });

describe("a question of an agent on the Responses API", () => {
  const api = responsesSuite();
  const scope = () => ({ orgId: api.ctx.orgId, spaceId: api.ctx.defaultSpaceId });
  let agent: string;
  let bodies: string[];
  beforeEach(async () => {
    bodies = [];
    agent = await seedServedAgent(api.ctx, "asker", {
      dependencies: { integrations: { [PLATFORM_INTEGRATION_ID]: "^1.0.0" } },
      integrations_configuration: { [PLATFORM_INTEGRATION_ID]: { tools: ["ask_user"] } },
      fields: {},
      _meta: { "dev.appstrate/interaction": { message: { required: true } } },
    });
  });

  /** Plays `answers` to the model's requests in order, then "Done.". */
  function serve(...answers: WireAnswer[]) {
    scriptModel(async (body) => {
      const step = bodies.push(body);
      return wireResponse("openai-completions", {
        id: String(step),
        ...(answers[step - 1] ?? { text: "Done." }),
      });
    });
  }

  const create = (params: Partial<ResponseCreateParamsNonStreaming> = {}) =>
    api.client.responses.create({ model: agent, input: "Prepare the report.", ...params });
  const goOn = ({ id }: { id: string }, ...input: ResponseInputItem[]) =>
    create({ previous_response_id: id, input });
  const calls = ({ output }: ApiResponse) =>
    output.flatMap((item) =>
      item.type === "function_call" ? [[item.name, item.call_id, item.status]] : [],
    );
  const results = (body: string) =>
    sentMessages(body)
      .map(
        (message) => JSON.parse(message) as { role: string; tool_call_id: string; content: string },
      )
      .flatMap(({ role, tool_call_id, content }) =>
        role === "tool" ? [[tool_call_id, content]] : [],
      );

  async function refusal(request: Promise<unknown>) {
    const before = await db.$count(runs);
    const err = await request.then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    if (!(err instanceof OpenAI.APIError)) throw new Error(`Not refused: ${String(err)}`);
    expect(await db.$count(runs)).toBe(before);
    const { status, code, param, message } = err;
    return { status, code, param, message };
  }

  it("is a call of a response that completed, the same streamed and read", async () => {
    serve({ text: "One thing first.", calls: [asks(COUNTRY)] });
    const events: ResponseStreamEvent[] = [];
    const stream = api.client.responses.stream({ model: agent, input: "Prepare the report." });
    for await (const event of stream) events.push(event);
    const asked = await stream.finalResponse();

    expect(asked).toMatchObject({ status: "completed", tools: [], error: null });
    expect(asked.output.map(({ type }) => type)).toEqual(["message", "function_call"]);
    expect(asked.output[1]).toMatchObject({
      id: `fc_${asked.id}_0`,
      call_id: "call_q",
      name: "ask_user",
      arguments: JSON.stringify({ questions: [COUNTRY] }),
      status: "completed",
    });
    expect(events.slice(-4).map(({ type }) => type)).toEqual([
      "response.function_call_arguments.delta",
      "response.function_call_arguments.done",
      "response.output_item.done",
      "response.completed",
    ]);
    expect((await runEnded(asked.id)).status).toBe("input_required");
    const last = events.at(-1)!;
    if (last.type !== "response.completed") throw new Error(last.type);
    const read = await api.client.responses.retrieve(asked.id);
    expect(read.output).toEqual(last.response.output);
  });

  it("is answered by the output of its call, as a reply or as a text", async () => {
    for (const [given, reply, told] of [
      [
        { answers: [{ choices: ["France"] }] },
        { answers: [{ choices: ["France"] }] },
        "Chosen: France",
      ],
      ["Belgium", { answers: [{ text: "Belgium" }] }, "Written: Belgium"],
      [{ skipped: true }, { skipped: true }, "No answer: go on"],
    ] as const) {
      bodies = [];
      serve({ calls: [asks(COUNTRY)] }, { text: "Noted." });
      const asked = await create();
      const next = await goOn(asked, output("call_q", given));
      expect(next).toMatchObject({ output_text: "Noted.", previous_response_id: asked.id });
      expect(await openingAnswer(scope(), next.id)).toEqual(reply as never);
      expect(await runEnded(next.id)).toMatchObject({ input: null, clientTools: null });
      expect(results(bodies[1]!)).toEqual([["call_q", expect.stringContaining(told)]]);
    }
  });

  it("is answered again only once the run its answer started did not succeed", async () => {
    serve({ calls: [paints, asks(COUNTRY)] });
    const asked = await create({ tools: [PAINT] });
    const given = [output("call_p", "Blue."), output("call_q", "France")];
    const colleague = authHeaders(await memberContext(api.ctx, "admin"));
    let last = await goOn(asked, ...given);
    for (const status of ["failed", "timeout", "cancelled"] as const) {
      expect(await refusal(goOn(asked, ...given))).toMatchObject({ code: "run_already_answered" });
      await db.update(runs).set({ status: "running" }).where(eq(runs.id, last.id));
      expect(await refusal(goOn(asked, ...given))).toMatchObject({ code: "run_already_answered" });
      await db.update(runs).set({ status }).where(eq(runs.id, last.id));

      const theirs = { model: agent, previous_response_id: asked.id, input: given };
      const refused = await postJson(api.ctx, "/api/responses", theirs, colleague);
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ error: { code: "run_answer_not_yours" } });
      // The other doors have the replay of that run.
      const other = await postJson(api.ctx, `/api/runs/${asked.id}/answer`, { skipped: true });
      expect(await other.json()).toMatchObject({ code: "run_already_answered" });

      last = await goOn(asked, ...given.toReversed());
      expect(last).toMatchObject({ output_text: "Done.", previous_response_id: asked.id });
      expect(results(bodies.at(-1)!)).toEqual([
        ["call_p", "Blue."],
        ["call_q", expect.stringContaining("Written: France")],
      ]);
    }
  });

  describe("given again after a failure, takes the same request, whole", () => {
    const [painted, france, message] = [
      output("call_p", "Blue."),
      output("call_q", "France"),
      says("France."),
    ];
    const [red, canada, other] = [
      output("call_p", "Red."),
      output("call_q", "Canada"),
      says("Canada."),
    ];
    it.each<[string, ResponseInputItem[], ResponseInputItem[][]]>([
      [
        "a reply",
        [painted, france],
        [
          [painted, canada],
          [red, france],
          [painted, message],
          [painted, france, message],
        ],
      ],
      [
        "a message, which is the reply",
        [painted, message],
        [
          [painted, other],
          [red, message],
          [painted, france],
          [painted, france, message],
        ],
      ],
      [
        "a reply and a message",
        [painted, france, message],
        [
          [painted, canada, message],
          [painted, france, other],
          [red, france, message],
          [painted, france],
        ],
      ],
    ])("%s", async (_, given, others) => {
      serve({ calls: [paints, asks(COUNTRY)] });
      const asked = await create({ tools: [PAINT] });
      const failed = await goOn(asked, ...given);
      await db.update(runs).set({ status: "failed" }).where(eq(runs.id, failed.id));
      for (const changed of others) {
        expect(await refusal(goOn(asked, ...changed))).toMatchObject({
          status: 409,
          code: "run_already_answered",
        });
      }
      expect(await goOn(asked, ...given)).toMatchObject({ status: "completed" });
    });
  });

  it("is the same though its text holds what the database cannot store", async () => {
    serve({ calls: [paints, asks(COUNTRY)] });
    const asked = await create({ tools: [PAINT] });
    const given = [
      output("call_p", "Blue\\u0000."),
      output("call_q", '{"answers":[{"text":"Fr\\u0000ance"}]}'),
    ];
    const failed = await goOn(asked, ...given);
    await db.update(runs).set({ status: "failed" }).where(eq(runs.id, failed.id));
    expect(await goOn(asked, ...given)).toMatchObject({ status: "completed" });
  });

  it("is owed beside the calls of the application's tools, or left to a message", async () => {
    serve({ calls: [paints, asks(COUNTRY)] });
    const asked = await create({ tools: [PAINT] });
    expect(calls(asked)).toEqual([
      ["paint", "call_p", "completed"],
      ["ask_user", "call_q", "completed"],
    ]);
    const read = await api.client.responses.retrieve(asked.id);
    expect(read).toMatchObject({ status: "completed", completed_at: expect.any(Number) });
    expect(read.output).toEqual(asked.output);
    const [painted, france] = [output("call_p", "Blue."), output("call_q", "France")];
    const missing = "No tool output found for function call call_p.";
    for (const input of [[france], [france, says("Go on.")], [says("France.")]]) {
      expect((await refusal(goOn(asked, ...input))).message).toContain(missing);
    }
    expect(await refusal(goOn(asked, painted))).toMatchObject({
      status: 400,
      code: "answer_required",
      param: "message",
      message: expect.stringContaining("output of its `ask_user` call"),
    });

    const told = {
      reply: ["call_q", expect.stringContaining("Written: France")],
      message: ["call_q", "Answered by the message that follows."],
    };
    for (const [input, question, said] of [
      [[france, painted], told.reply, undefined],
      [[painted, says("France.")], told.message, "France."],
      [[painted, france, says("In blue.")], told.reply, "In blue."],
    ] as const) {
      // The run that answered gone, the one that asked waits again.
      await db.delete(runs).where(eq(runs.previousRunId, asked.id));
      const next = await goOn(asked, ...input);
      expect(next.output_text).toBe("Done.");
      expect(results(bodies.at(-1)!)).toEqual([["call_p", "Blue."], question]);
      expect(await runEnded(next.id)).toMatchObject({
        message: said ? { text: said, files: [] } : null,
        input: null,
      });
      // Who reads the run that asked is told the answer, after the results or not.
      const run = await getTestApp().request(`/api/runs/${asked.id}`, {
        headers: authHeaders(api.ctx),
      });
      expect(await run.json()).toMatchObject({
        answered_by_run_id: next.id,
        question: {
          answer: input.some((item) => item === france)
            ? { answers: [{ text: "France" }] }
            : { in_message: true },
        },
      });
      if (said) expect(bodies.at(-1)).toContain(said);
    }
  });

  it("refuses what is no reply to it, and keeps waiting", async () => {
    serve({ calls: [asks(COUNTRY, { question: "Which year?" })] });
    const asked = await create();
    const both = { answers: [{ choices: ["France"] }, { text: "2026" }] };
    for (const [input, detail] of [
      [
        [output("call_q", "France, 2026")],
        `2 answers are expected and 1 given: ${QUESTION_REPLY_FORMS}`,
      ],
      [[output("call_q", { answers: "France" })], `is not a reply: ${QUESTION_REPLY_FORMS}`],
      [[output("call_q", { answers: [{ choices: ["Spain"] }, {}] })], "names a choice"],
      [
        [output("call_q", both), output("call_q", both)],
        "No tool call found for function call output with call_id call_q",
      ],
      [[output("call_x", "France")], "No tool call found"],
    ] as const) {
      expect(await refusal(goOn(asked, ...input))).toMatchObject({
        status: 400,
        code: "invalid_request",
        param: "input",
        message: expect.stringContaining(detail),
      });
    }
    expect((await goOn(asked, output("call_q", both))).status).toBe("completed");
  });

  it("is no call of a run that was stopped on it", async () => {
    serve({ calls: [asks(COUNTRY)] });
    const { id } = await create();
    await db.update(runs).set({ status: "cancelled" }).where(eq(runs.id, id));
    expect((await api.client.responses.retrieve(id)).output).toEqual([]);
  });

  it("is given the same answer by a replay, unless the run also opened on results", async () => {
    serve({ calls: [asks(COUNTRY)] });
    const alone = await goOn(await create(), output("call_q", "France"), says("Quickly."));
    serve({ calls: [paints, asks(COUNTRY)] });
    bodies = [];
    const beside = await goOn(
      await create({ tools: [PAINT] }),
      output("call_p", "Blue."),
      output("call_q", "France"),
    );
    const replay = ({ id }: { id: string }) =>
      postJson(api.ctx, `/api/agents/${agent}/run`, { rerun_from: id });
    const { id } = await created(await replay(alone));
    expect(await runEnded(id)).toMatchObject({
      status: "success",
      message: { text: "Quickly.", files: [] },
      input: null,
    });
    expect(await openingAnswer(scope(), id)).toEqual({ answers: [{ text: "France" }] });
    const refused = await replay(beside);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "run_has_client_tools" });
  });
});
