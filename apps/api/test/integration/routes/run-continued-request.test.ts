// SPDX-License-Identifier: Apache-2.0

/**
 * What a launch that continues a run is, told by what that run waits for and never by its caller: a
 * new request, judged in full, or the one answer to a question, which takes no parameter. An
 * application that owes the results of its own tools: `integration/services/run-client-tools.test.ts`;
 * what the run that answers is launched with: `run-answer.test.ts`.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { AGENT_MESSAGE_MAX_BYTES } from "@appstrate/core/agent-message";
import { packages, runs, spacePackages } from "@appstrate/db/schema";
import type { EnrichedRun, RunQuestion } from "@appstrate/shared-types";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import { openingResponse } from "../../../src/services/run-question.ts";
import { appendTranscriptEntry } from "../../../src/services/state/transcript.ts";
import type { AgentManifest } from "../../../src/types/index.ts";
import { getTestApp } from "../../helpers/app.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { PERIOD, seedAskingTurn, seedTurn } from "../../helpers/conversation-fixtures.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  inlineAgentManifest,
  waitForRunPipelineSettled,
} from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { seedSchedulableAgent } from "../../helpers/schedule-fixtures.ts";
import {
  created,
  postJson,
  runEnded,
  scriptedRuns,
  scriptModel,
  seedScriptedModel,
  taskOf,
} from "../../helpers/scripted-model.ts";
import { seedInlineAgent, seedUpload } from "../../helpers/seed.ts";

const app = getTestApp();

const TEXT = { type: "string" };
const REPLY = { answers: [{ choices: ["Monthly"] }] };
const MONTHLY = { text: "Monthly" };
const TAXES = { input: { topic: "Taxes" } };

type Said = { text?: string; files?: string[] };
type ReadRun = EnrichedRun & { question: RunQuestion | null };

/** What an agent declares: its message, and its parameters. */
interface Declared {
  message?: { required?: boolean; attachments?: boolean };
  properties?: Record<string, unknown>;
  required?: string[];
}

const TOPIC: Declared = { properties: { topic: TEXT }, required: ["topic"] };
/** Requires all that an agent can of a new request. */
const DEMANDING: Declared = { ...TOPIC, message: { required: true, attachments: true } };

const manifestOf = ({ message, ...schema }: Declared) => ({
  ...inlineAgentManifest(),
  ...(schema.properties ? { input: { schema: { type: "object", ...schema } } } : {}),
  ...(message ? { _meta: { "dev.appstrate/interaction": { message } } } : {}),
});

const REFUSED = {
  messageRequired: { status: 400, code: "message_required", param: "message" },
  topicRequired: { status: 400, code: "validation_failed", errors: [{ field: "input.topic" }] },
  answerRequired: { status: 400, code: "answer_required", param: "message" },
  takesNoMessage: { status: 400, code: "agent_takes_no_message", param: "message" },
  takesNoParameters: { status: 400, code: "answer_takes_no_parameters", param: "input" },
  answered: { status: 409, code: "run_already_answered" },
};

describe("a launch that continues a run", () => {
  let ctx: TestContext;
  /** The tasks the model of the runs received. */
  let tasks: string[];
  let restoreSystemPackages: () => void;

  scriptedRuns(() => restoreSystemPackages());

  beforeEach(async () => {
    await truncateAll();
    restoreSystemPackages = await installRuntimeBoundSystemPackages();
    ctx = await createTestContext({ orgSlug: "continued" });
    await setDefaultModel(ctx.orgId, await seedScriptedModel(ctx.orgId));
    tasks = [];
    answering();
  });

  const answering = () =>
    scriptModel(async (body) => {
      tasks.push(taskOf(body));
      return "Done.";
    });
  const failing = () =>
    scriptModel(async () => Response.json({ error: { message: "Down" } }, { status: 400 }));

  async function seedAgent(declared: Declared, name = "agent"): Promise<string> {
    const id = `@${ctx.org.slug}/${name}`;
    await seedSchedulableAgent({
      id,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      manifest: { ...manifestOf(declared), name: id, version: "1.0.0", author: "tester" },
    });
    return id;
  }

  const lockEmpty = (agent: string, field: string) =>
    db
      .update(spacePackages)
      .set({ inputSettings: { values: {}, locked: [field] } })
      .where(eq(spacePackages.packageId, agent));

  const upload = (name = "notes.txt", text = "My notes") => seedUpload(ctx, { name, text });

  const launch = (agent: string, body: Record<string, unknown>) =>
    postJson(ctx, `/api/agents/${agent}/run`, body);
  const reply = (id: string, body: Record<string, unknown> = REPLY) =>
    postJson(ctx, `/api/runs/${id}/answer`, body);

  /** The refusal of a request that made no run. */
  async function refusal(send: () => Response | Promise<Response>) {
    const before = await db.$count(runs);
    const response = await send();
    expect(await db.$count(runs)).toBe(before);
    return response.json();
  }

  async function read(id: string): Promise<ReadRun> {
    const response = await app.request(`/api/runs/${id}`, { headers: authHeaders(ctx) });
    expect(response.status).toBe(200);
    return (await response.json()) as ReadRun;
  }

  describe("that waits for nothing", () => {
    it("is a new request, judged as one", async () => {
      const agent = await seedAgent(DEMANDING);
      const turn = await seedTurn(ctx, agent, { input: { topic: "Invoices" } });
      const next = (body: Record<string, unknown>) =>
        launch(agent, { previous_response_id: turn.id, ...body });
      for (const [body, problem] of [
        [{}, REFUSED.messageRequired],
        [{ message: { text: " \n" } }, REFUSED.messageRequired],
        [TAXES, REFUSED.messageRequired],
        [{ message: MONTHLY }, REFUSED.topicRequired],
      ] as const) {
        expect(await refusal(() => next(body)), JSON.stringify(body)).toMatchObject(problem);
      }
      expect(await created(await next({ message: MONTHLY, ...TAXES }))).toMatchObject({
        previous_response_id: turn.id,
        message: MONTHLY,
        input: TAXES.input,
      });
    });

    it("may bring parameters alone, or nothing, to an agent that requires no more", async () => {
      const agent = await seedAgent({ message: {}, properties: { topic: TEXT } });
      for (const body of [{}, TAXES]) {
        const turn = await seedTurn(ctx, agent);
        const run = await created(await launch(agent, { previous_response_id: turn.id, ...body }));
        expect(run).toMatchObject({ message: null, input: "input" in body ? body.input : null });
      }
    });
  });

  describe("that asked a question", () => {
    it("answers it by a message, whatever the agent requires of a new request", async () => {
      const agent = await seedAgent(DEMANDING);
      const said: [Said, Record<string, unknown>][] = [
        [MONTHLY, { text: "Monthly", files: [] }],
        [{ files: [await upload()] }, { text: "", files: [{ name: "notes.txt" }] }],
      ];
      for (const [message, recorded] of said) {
        const asked = await seedAskingTurn(ctx, agent, { input: { topic: "Invoices" } });
        const run = await created(await launch(agent, { previous_response_id: asked.id, message }));
        expect(run).toMatchObject({
          previous_response_id: asked.id,
          message: recorded,
          input: null,
        });
        expect(await read(asked.id)).toMatchObject({
          answered: true,
          answered_by_run_id: run.id,
          question: { answer: { in_message: true } },
        });
      }
    });

    it("answers it once a required parameter can no longer be given", async () => {
      const agent = await seedAgent(DEMANDING);
      await lockEmpty(agent, "topic");
      const plain = await seedTurn(ctx, agent);
      const next = { previous_response_id: plain.id, message: MONTHLY };
      expect(await refusal(() => launch(agent, next))).toMatchObject({
        code: "agent_requires_parameters",
        param: "input",
      });
      const [first, second] = [await seedAskingTurn(ctx, agent), await seedAskingTurn(ctx, agent)];
      const byMessage = { previous_response_id: first.id, message: MONTHLY };
      expect(await created(await launch(agent, byMessage))).toMatchObject({ input: null });
      expect(await created(await reply(second.id))).toMatchObject({ input: null });
    });

    it("answers it by a reply, with a message or without, each read by the model", async () => {
      const agent = await seedAgent(DEMANDING);
      const [first, second] = [await seedAskingTurn(ctx, agent), await seedAskingTurn(ctx, agent)];
      const plain = await created(await reply(first.id));
      expect(plain).toMatchObject({ message: null, input: null });
      await runEnded(plain.id);

      let request = "";
      scriptModel(async (body) => {
        request = body;
        return "Done.";
      });
      const message = { text: "Start in June.", files: [await upload()] };
      const both = await created<EnrichedRun>(await reply(second.id, { ...REPLY, message }));
      expect(both).toMatchObject({
        message: { text: "Start in June.", files: [{ name: "notes.txt", size: 8 }] },
        message_withheld: false,
        input: null,
        file_counts: { input: 1 },
      });
      expect((await read(second.id)).question!.answer).toEqual(REPLY);
      expect(await runEnded(both.id)).toMatchObject({ status: "success", messageAuthored: true });
      expect(request).toContain("Chosen: Monthly");
      expect(taskOf(request)).toContain("Start in June.");
      expect(taskOf(request)).toContain("notes.txt");
    });

    it("has to answer it: nothing, or parameters alone, says nothing", async () => {
      const agents = [await seedAgent(DEMANDING), await seedAgent(TOPIC, "silent")];
      for (const agent of agents) {
        const asked = await seedAskingTurn(ctx, agent);
        for (const body of [{}, { message: { text: " " } }, TAXES, { input: {} }]) {
          const sent = { previous_response_id: asked.id, ...body };
          const problem = await refusal(() => launch(agent, sent));
          expect(problem, JSON.stringify(sent)).toMatchObject(REFUSED.answerRequired);
          expect((problem as { detail: string }).detail).toContain(`'${agent}'`);
        }
        expect(await read(asked.id)).toMatchObject({ answered: false });
      }
    });

    it("changes no parameter with its answer", async () => {
      const agent = await seedAgent(DEMANDING);
      const asked = await seedAskingTurn(ctx, agent);
      const answer = { previous_response_id: asked.id, message: MONTHLY };
      const problem = await refusal(() => launch(agent, { ...answer, ...TAXES }));
      expect(problem).toMatchObject(REFUSED.takesNoParameters);
      expect((problem as { detail: string }).detail).toContain(`'${agent}'`);
      // An empty `input` holds no parameter.
      await created(await launch(agent, { ...answer, input: {} }));
    });

    it("answers on its card alone an agent that takes no message", async () => {
      const agent = await seedAgent(TOPIC);
      const asked = await seedAskingTurn(ctx, agent);
      for (const send of [
        () => launch(agent, { previous_response_id: asked.id, message: MONTHLY }),
        () => reply(asked.id, { ...REPLY, message: MONTHLY }),
      ]) {
        expect(await refusal(send)).toMatchObject(REFUSED.takesNoMessage);
      }
      expect(await created(await reply(asked.id))).toMatchObject({ message: null, input: null });
    });

    it("has its message judged as any other", async () => {
      const agent = await seedAgent({ message: {} });
      const asked = await seedAskingTurn(ctx, agent);
      const text = "a".repeat(AGENT_MESSAGE_MAX_BYTES + 1);
      for (const [message, problem] of [
        [{ text }, { code: "message_too_large", param: "message" }],
        [
          { files: [await upload()] },
          { code: "agent_takes_no_attachment", param: "message.files" },
        ],
      ] as const) {
        for (const send of [
          () => launch(agent, { previous_response_id: asked.id, message }),
          () => reply(asked.id, { ...REPLY, message }),
        ]) {
          expect(await refusal(send)).toMatchObject({ status: 400, ...problem });
        }
      }
    });

    it("is no reply on its card with a message alone", async () => {
      const agent = await seedAgent(DEMANDING);
      const asked = await seedAskingTurn(ctx, agent);
      expect(await refusal(() => reply(asked.id, { message: MONTHLY }))).toMatchObject({
        status: 400,
        code: "validation_failed",
      });
    });

    it("comes too late once it was answered, whatever it brings", async () => {
      const agent = await seedAgent(DEMANDING);
      const asked = await seedAskingTurn(ctx, agent);
      const answered = await created(await reply(asked.id));
      for (const send of [
        ...[{}, { message: MONTHLY }, TAXES, { message: MONTHLY, ...TAXES }].map(
          (body) => () => launch(agent, { previous_response_id: asked.id, ...body }),
        ),
        () => reply(asked.id),
        () => reply(asked.id, { ...REPLY, message: MONTHLY }),
      ]) {
        expect(await refusal(send)).toMatchObject({
          ...REFUSED.answered,
          answered_by_run_id: answered.id,
        });
      }
    });
  });

  describe("of an inline run", () => {
    const seedInline = (declared: Declared) =>
      seedInlineAgent({
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
        manifest: manifestOf(declared) as unknown as AgentManifest,
        prompt: "List the invoices.",
      });
    const inline = (declared: Declared, body: Record<string, unknown>) =>
      postJson(ctx, "/api/runs/inline", {
        manifest: manifestOf(declared),
        prompt: "The monthly ones.",
        ...body,
      });

    it("answers its question by the prompt, or by a message its manifest declares", async () => {
      const said = (id: string, declared: Declared, body = {}) =>
        inline(declared, { previous_response_id: id, ...body });
      const byPrompt = await seedAskingTurn(ctx, await seedInline({}));
      const run = await created(await said(byPrompt.id, DEMANDING));
      expect(run).toMatchObject({ message: null, input: null });
      expect(await read(byPrompt.id)).toMatchObject({
        answered_by_run_id: run.id,
        question: { answer: { in_message: true } },
      });

      const byMessage = await seedAskingTurn(ctx, await seedInline({}));
      const message = { message: MONTHLY };
      expect(await refusal(() => said(byMessage.id, {}, message))).toMatchObject(
        REFUSED.takesNoMessage,
      );
      for (const path of ["/api/runs/inline", "/api/runs/inline/validate"]) {
        const sent = { previous_response_id: byMessage.id, ...message, ...TAXES };
        const body = { manifest: manifestOf(DEMANDING), prompt: "Go on.", ...sent };
        const refused = (await refusal(() => postJson(ctx, path, body))) as {
          code: string;
          errors?: { field: string; code: string }[];
        };
        const { field, code } = refused.errors?.[0] ?? { field: "input", code: refused.code };
        expect({ field, code }, path).toEqual({
          field: "input",
          code: "answer_takes_no_parameters",
        });
      }
      expect(await created(await said(byMessage.id, DEMANDING, message))).toMatchObject(message);
    });

    it("is judged by its dry run as the answer it is", async () => {
      const asked = await seedAskingTurn(ctx, await seedInline({}));
      const finished = await seedTurn(ctx, await seedInline({}));
      const verdict = async (id: string) => {
        const body = {
          manifest: manifestOf(DEMANDING),
          prompt: "Go on.",
          previous_response_id: id,
        };
        const response = await postJson(ctx, "/api/runs/inline/validate", body);
        const { errors = [] } = (await response.json()) as { errors?: { code: string }[] };
        return { status: response.status, codes: errors.map(({ code }) => code) };
      };
      expect(await verdict(asked.id)).toEqual({ status: 200, codes: [] });
      expect(await verdict(finished.id)).toEqual({
        status: 400,
        codes: ["invalid_input", "message_required"],
      });
    });

    it("is answered on its card with a message, under the declaration it asked with", async () => {
      const shadow = await seedInline(DEMANDING);
      const asked = await seedAskingTurn(ctx, shadow);
      const run = await created<EnrichedRun>(
        await reply(asked.id, { ...REPLY, message: { ...MONTHLY, files: [await upload()] } }),
      );
      expect(run).toMatchObject({
        message: { text: "Monthly", files: [{ name: "notes.txt" }] },
        input: null,
      });
      const [composed] = await db.select().from(packages).where(eq(packages.id, run.packageId!));
      expect(composed!.draftContent).toBe("List the invoices.");

      const silent = await seedAskingTurn(ctx, await seedInline({}));
      const both = { ...REPLY, message: MONTHLY };
      expect(await refusal(() => reply(silent.id, both))).toMatchObject(REFUSED.takesNoMessage);
    });
  });

  describe("again", () => {
    it("is refused with another message, in the place of an answer that failed", async () => {
      const agent = await seedAgent(DEMANDING);
      const asked = await seedAskingTurn(ctx, agent);
      failing();
      const yes = { previous_response_id: asked.id, message: { text: "Yes" } };
      const failed = await created(await launch(agent, yes));
      expect((await runEnded(failed.id)).status).toBe("failed");

      answering();
      const no = { message: { text: "No" } };
      for (const body of [
        { previous_response_id: asked.id, ...no },
        { rerun_from: failed.id, ...no },
        { rerun_from: failed.id, ...TAXES },
        { rerun_from: failed.id, message: { files: [await upload()] } },
      ]) {
        expect(await refusal(() => launch(agent, body)), JSON.stringify(body)).toMatchObject({
          ...REFUSED.answered,
          answered_by_run_id: failed.id,
        });
      }
      // A blank message is none, an empty `input` no parameter.
      for (const beside of [{}, { message: { text: " " } }, { input: {} }]) {
        const again = await created(await launch(agent, { rerun_from: failed.id, ...beside }));
        expect(again).toMatchObject({
          previous_response_id: asked.id,
          message: { text: "Yes" },
          input: null,
        });
        expect((await runEnded(again.id)).status).toBe("success");
        expect(tasks.at(-1)).toContain("Yes");
      }
      expect(await read(asked.id)).toMatchObject({ answered_by_run_id: failed.id });
    });

    it("answers the same, its attachment with it, under another model", async () => {
      const agent = await seedAgent(DEMANDING);
      const asked = await seedAskingTurn(ctx, agent);
      const message = { text: "This one", files: [await upload()] };
      const first = await created<EnrichedRun>(
        await launch(agent, { previous_response_id: asked.id, message }),
      );
      const replied = await seedAskingTurn(ctx, agent);
      const second = await created<EnrichedRun>(
        await reply(replied.id, { ...REPLY, message: { files: [await upload("other.txt")] } }),
      );
      await waitForRunPipelineSettled();
      const modelId = await seedScriptedModel(ctx.orgId, "another");
      for (const run of [first, second]) {
        const generation = { temperature: 0.2 };
        const options = { rerun_from: run.id, modelId, generation };
        const again = await created<EnrichedRun>(await launch(agent, options));
        expect(again).toMatchObject({ message: run.message, input: null });
        expect(await runEnded(again.id)).toMatchObject({ status: "success", modelId });
      }
    });

    it("keeps the parameters that the record of the answer holds", async () => {
      const agent = await seedAgent(DEMANDING);
      const asked = await seedAskingTurn(ctx, agent);
      const input = { topic: "Monthly" };
      const answer = { previous: asked, taskStored: false, status: "failed" as const, input };
      const { orgId, id } = await seedTurn(ctx, agent, answer);
      const response = openingResponse({ callId: "call_ask", questions: [PERIOD] });
      await appendTranscriptEntry({ orgId }, { runId: id }, response);
      expect(await created(await launch(agent, { rerun_from: id }))).toMatchObject({
        previous_response_id: asked.id,
        message: null,
        input,
      });
    });

    it("is a new request when it re-runs one: what it asked waits on its own", async () => {
      const agent = await seedAgent(DEMANDING);
      const asked = await seedAskingTurn(ctx, agent, {
        message: { text: "Hello", files: [] },
        messageAuthored: true,
        input: { topic: "Invoices" },
      });
      const again = await created(
        await launch(agent, { rerun_from: asked.id, message: MONTHLY, ...TAXES }),
      );
      expect(again).toMatchObject({
        previous_response_id: null,
        message: MONTHLY,
        input: TAXES.input,
      });
      expect(await read(asked.id)).toMatchObject({ answered: false });
    });
  });
});
