// SPDX-License-Identifier: Apache-2.0

/**
 * An agent that asks the person its run acts for (`ask_user`), out of the chat: which runs are given
 * the tool, how one ends on it, and what the run that continues it opens on. The loops run in this
 * process on a scripted model, whose requests are read as it receives them.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { and, asc, eq, inArray } from "drizzle-orm";
import { notifications, packages, runs } from "@appstrate/db/schema";
import { PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import { QUESTION_LOST } from "@appstrate/core/run-status";
import { START_RUN_HOW_TO_ANSWER } from "@appstrate/core/start-run-client";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { completionFrame } from "../../../../../e2e/helpers/completion-stream.ts";
import { openingAnswer } from "../../../src/services/run-opening.ts";
import { ASK_USER_TOOL } from "../../../src/services/run-question.ts";
import { triggerScheduledRun } from "../../../src/services/scheduler.ts";
import { activatePackage, deactivatePackage } from "../../../src/services/space-packages.ts";
import {
  actingSuite,
  seedActingAgent,
  serveScripts,
  type Turn,
} from "../../helpers/acting-agent.ts";
import { getTestApp } from "../../helpers/app.ts";
import { authHeaders, type TestContext } from "../../helpers/auth.ts";
import {
  seedProxyConnection,
  seedProxyIntegration,
} from "../../helpers/credential-proxy-fixtures.ts";
import { db } from "../../helpers/db.ts";
import { apiIntegrationManifest } from "../../helpers/integration-manifests.ts";
import {
  created,
  launchInlineRun,
  postJson,
  runEnded,
  scriptModel,
} from "../../helpers/scripted-model.ts";
import { seedSchedule } from "../../helpers/seed.ts";
import { insertToolBlocks, policyTarget } from "../../helpers/tool-policy.ts";
import { runTranscript, warningSteps } from "../../helpers/transcript.ts";
import { clearTranscriptFault, failTranscriptInsert } from "../../helpers/transcript-fault.ts";

const QUESTIONS = [
  { question: "Which country?", choices: [{ label: "France" }, { label: "Canada" }] },
];
const ASK = { name: "ask_user", arguments: { questions: QUESTIONS } };
const TOOLS = ["log", "ask_user"];

const selecting = (tools: readonly string[]) => ({
  dependencies: { integrations: { [PLATFORM_INTEGRATION_ID]: "*" } },
  integrations_configuration: { [PLATFORM_INTEGRATION_ID]: { tools } },
});

describe("an agent that asks a question", () => {
  const suite = actingSuite();
  let ctx: TestContext;
  beforeEach(() => {
    ctx = suite.owner;
  });
  afterEach(clearTranscriptFault);

  /** An agent whose prompt says `You are <name>.`, taking a `message`. */
  const seedAsker = (
    name: string,
    tools: Parameters<typeof seedActingAgent>[0]["tools"] = TOOLS,
    manifest: Record<string, unknown> = {},
  ) =>
    seedActingAgent({
      id: `@${ctx.org.slug}/${name}`,
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      tools,
      manifest: {
        input: { schema: { type: "object", properties: { message: { type: "string" } } } },
        ...manifest,
      },
    });

  const post = async (path: string, body: unknown) =>
    (await created(await postJson(ctx, path, body))).id;
  const launch = (agentId: string, body: unknown = { input: {} }) =>
    post(`/api/agents/${agentId}/run`, body);

  const callIn = (entries: readonly TranscriptEntryBody[]) =>
    entries
      .flatMap((entry) =>
        entry.kind === "message" && entry.role === "assistant" ? entry.parts : [],
      )
      .find((part) => part.type === "tool_call" && part.question);
  async function expectAsked(runId: string) {
    const run = await runEnded(runId);
    expect({ status: run.status, error: run.error }).toEqual({
      status: "input_required",
      error: null,
    });
    expect(callIn(await runTranscript(runId))).toMatchObject({
      name: "ask_user",
      arguments: { questions: QUESTIONS },
    });
    return run;
  }
  const askedTool = ({ body }: Turn) =>
    (
      JSON.parse(body) as { tools: { function: { name: string; description: string } }[] }
    ).tools.find(({ function: { name } }) => name.endsWith("ask_user"))?.function;
  const messagesOf = ({ body }: Turn) =>
    (JSON.parse(body) as { messages: { role: string; content: unknown }[] }).messages;
  const contentOf = (turn: Turn, role: string) =>
    JSON.stringify(messagesOf(turn).findLast((message) => message.role === role)?.content);

  const CHILD = { kind: "agent", scope: "@acting", name: "child" };
  const starting = (call: Record<string, unknown>) => () => ({
    name: "start_run",
    arguments: call,
  });
  /** The children of `parents`, oldest first. */
  const childrenOf = (...parents: string[]) =>
    db.select().from(runs).where(inArray(runs.originRunId, parents)).orderBy(asc(runs.startedAt));

  describe("asks, and its run ends on the question", () => {
    it("launched by hand", async () => {
      const turns = serveScripts({ "You are asker": [() => ASK] });
      await expectAsked(await launch(await seedAsker("asker")));
      const [turn, ...more] = turns["You are asker"]!;
      expect(more).toEqual([]);
      expect(askedTool(turn!)).toMatchObject({
        name: "ask_user",
        description: ASK_USER_TOOL.description,
      });
      expect(turn!.body).toContain("Ask what you need to know with `ask_user`");
    });

    it("launched by a schedule", async () => {
      serveScripts({ "You are asker": [() => ASK] });
      const packageId = await seedAsker("asker");
      const { orgId, defaultSpaceId: spaceId, user } = ctx;
      const schedule = await seedSchedule({ packageId, orgId, spaceId, userId: user.id });
      await triggerScheduledRun(schedule.id);
      const [run] = await db.select().from(runs).where(eq(runs.scheduleId, schedule.id));
      await expectAsked(run!.id);
    });

    it("as an inline run", async () => {
      serveScripts({ "Do it inline": [() => ASK] });
      await expectAsked(await launchInlineRun(ctx, "Do it inline", selecting(TOOLS)));
    });

    it("as a child run, whose parent reads the questions", async () => {
      const child = await seedAsker("child");
      const turns = serveScripts({
        "You are child": [() => ASK],
        "You are parent": [starting(CHILD), () => "Done."],
      });
      const parent = await launch(await seedAsker("parent", ["start_run"]));
      expect((await runEnded(parent)).status).toBe("success");
      const [run] = await db
        .select()
        .from(runs)
        .where(and(eq(runs.originRunId, parent), eq(runs.packageId, child)));
      await expectAsked(run!.id);
      expect(turns["You are parent"]!.at(-1)!.results.at(-1)).toContain("Which country?");
      // Its own agent selects no such tool.
      expect(turns["You are parent"]![0]!.offered).not.toContain("ask_user");
    });
  });

  describe("answered, a run a schedule fired goes on under what that schedule picked", () => {
    const SERVICE = "@acting/service";
    const connect = () => seedProxyConnection(ctx, SERVICE, "primary", { token: "t" });
    beforeEach(() =>
      seedProxyIntegration(
        ctx,
        apiIntegrationManifest({
          name: SERVICE,
          apiCall: { authKey: "primary" },
          auths: {
            primary: { type: "api_key", authorizedUris: ["https://service.example.com/**"] },
          },
        }),
      ),
    );

    /** The run a schedule holding these picks fires, once it has asked: it was bound to nothing. */
    async function firedAndAsked(connectionOverrides?: Record<string, string[]>) {
      serveScripts({ "You are asker": [() => ASK, () => "Done."] });
      const { dependencies, integrations_configuration } = selecting(TOOLS);
      const packageId = await seedAsker("asker", TOOLS, {
        dependencies: { integrations: { ...dependencies.integrations, [SERVICE]: "^1.0.0" } },
        integrations_configuration: {
          ...integrations_configuration,
          [SERVICE]: { tools: ["api_call"] },
        },
      });
      const { orgId, defaultSpaceId: spaceId, user } = ctx;
      const fired = { packageId, orgId, spaceId, userId: user.id };
      const schedule = await seedSchedule({ ...fired, connectionOverrides });
      await triggerScheduledRun(schedule.id);
      const [run] = await db.select().from(runs).where(eq(runs.scheduleId, schedule.id));
      const asked = await expectAsked(run!.id);
      expect(asked.resolvedConnections).toMatchObject({ [SERVICE]: [] });
      return asked.id;
    }
    async function boundOnceAnswered(runId: string) {
      const answers = [{ choices: ["France"] }];
      const next = await runEnded(await post(`/api/runs/${runId}/answer`, { answers }));
      expect(next).toMatchObject({ status: "success", previousRunId: runId });
      return next.resolvedConnections![SERVICE]!.map(({ connectionId }) => connectionId);
    }

    it("none stays none, though the person has a connection", async () => {
      await connect();
      expect(await boundOnceAnswered(await firedAndAsked({ [SERVICE]: [] }))).toEqual([]);
    });

    it("none stays none, though the integration was off when it fired", async () => {
      await connect();
      const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
      await deactivatePackage(scope, SERVICE);
      const asked = await firedAndAsked({ [SERVICE]: [] });
      await activatePackage(scope, SERVICE);
      expect(await boundOnceAnswered(asked)).toEqual([]);
    });

    it("nothing picked: the connection made since is used", async () => {
      const asked = await firedAndAsked();
      const connected = await connect();
      expect(await boundOnceAnswered(asked)).toEqual([connected]);
    });
  });

  describe("is not given the tool", () => {
    async function expectWithout(runId: string, turns: Record<string, Turn[]>, who: string) {
      expect((await runEnded(runId)).status).toBe("success");
      const turn = turns[who]![0]!;
      expect(turn.offered).toContain("log");
      expect(turn.offered).not.toContain("ask_user");
      expect(turn.body).not.toContain("`ask_user`");
    }

    for (const [name, tools] of [
      ["does not select it", ["log"]],
      ["selects every tool", "*"],
      ["leaves the default selection", null],
    ] as const) {
      it(`when it ${name}`, async () => {
        const turns = serveScripts({ "You are asker": [() => "Done."] });
        const runId = await launch(await seedAsker("asker", tools));
        await expectWithout(runId, turns, "You are asker");
        expect((await runEnded(runId)).metadata ?? {}).not.toHaveProperty("unavailable_tools");
      });
    }

    it("when its space blocks it, which its run is told", async () => {
      await insertToolBlocks(policyTarget(ctx, PLATFORM_INTEGRATION_ID), ["ask_user"]);
      const turns = serveScripts({ "You are asker": [() => "Done."] });
      const runId = await launch(await seedAsker("asker"));
      await expectWithout(runId, turns, "You are asker");
      expect((await runEnded(runId)).metadata).toMatchObject({
        unavailable_tools: [
          {
            integration_id: PLATFORM_INTEGRATION_ID,
            name: "ask_user",
            reason: "blocked_in_space",
          },
        ],
      });
    });

    it("as an inline child that does not name it, and is when it does", async () => {
      const start = (prompt: string, manifest: Record<string, unknown>) =>
        starting({ kind: "inline", prompt, manifest: { display_name: "Child", ...manifest } });
      const turns = serveScripts({
        "You are parent": [
          start("Inherit all", {}),
          start("Name the tool", selecting(["ask_user"])),
          () => "Done.",
        ],
        "Inherit all": [() => "Done."],
        "Name the tool": [() => ASK],
      });
      const parent = await launch(await seedAsker("parent", [...TOOLS, "start_run"]));
      expect((await runEnded(parent)).status).toBe("success");
      const children = await childrenOf(parent);
      const byStatus = (status: string) => children.find((run) => run.status === status)!.id;
      await expectWithout(byStatus("success"), turns, "Inherit all");
      await expectAsked(byStatus("input_required"));
    });
  });

  it("fails when its question could not be stored, and notifies of no question", async () => {
    serveScripts({ "You are asker": [() => ASK] });
    const agentId = await seedAsker("asker");
    await failTranscriptInsert("Canada", "40001");
    const run = await runEnded(await launch(agentId));
    expect(run.status).toBe("failed");
    expect(run.error).toBe(QUESTION_LOST);
    expect(await warningSteps(run.id, "events_lost")).toMatchObject([{ data: { count: 1 } }]);
    const told = await db.select().from(notifications).where(eq(notifications.runId, run.id));
    expect(told.map(({ type }) => type)).toEqual(["run_failed"]);
  }, 20_000);

  it("fails when its question could not be stored, though a message cut on one was", async () => {
    // The answer stops in the middle of the call's arguments.
    const asking = {
      index: 0,
      id: "call_cut",
      type: "function",
      function: { name: "ask_user", arguments: '{"questions":[{"question":"Which cou' },
    };
    const cut = `data: ${JSON.stringify(completionFrame({ role: "assistant", tool_calls: [asking] }))}\n\n`;
    let requests = 0;
    scriptModel(async () =>
      ++requests === 1
        ? new Response(cut, { headers: { "content-type": "text/event-stream" } })
        : ASK,
    );
    const agentId = await seedAsker("asker");
    await failTranscriptInsert("Canada", "40001");
    const run = await runEnded(await launch(agentId));
    expect(requests).toBe(2);
    expect((await runTranscript(run.id)).filter((entry) => entry.kind === "message")).toMatchObject(
      [
        { role: "system" },
        { role: "user" },
        {
          role: "assistant",
          finish_reason: "error",
          parts: [{ type: "tool_call", id: "call_cut", question: true }],
        },
      ],
    );
    expect({ status: run.status, error: run.error }).toEqual({
      status: "failed",
      error: QUESTION_LOST,
    });
    const read = await getTestApp().request(`/api/runs/${run.id}`, { headers: authHeaders(ctx) });
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ status: "failed", question: null });
  }, 20_000);

  it("reads the question it accepted, not one whose refusal could not be stored", async () => {
    const refused = { question: "Which year?" };
    serveScripts({
      "You are asker": [
        () => ({ name: "ask_user", arguments: { questions: Array(5).fill(refused) } }),
        () => [ASK, { name: "ask_user", arguments: { questions: [refused] } }],
      ],
    });
    const agentId = await seedAsker("asker");
    await failTranscriptInsert("tool_call_response", "40001");
    const run = await runEnded(await launch(agentId));
    await clearTranscriptFault();
    expect(run).toMatchObject({ status: "input_required", error: null });
    expect(await warningSteps(run.id, "events_lost")).toHaveLength(2);
    const read = async () => {
      const headers = authHeaders(ctx);
      const response = await getTestApp().request(`/api/runs/${run.id}`, { headers });
      return (await response.json()) as { status: string; question: { asked: unknown } };
    };
    const asked = { questions: QUESTIONS };
    expect(await read()).toMatchObject({ status: "input_required", question: { asked } });

    const abandoned = await postJson(ctx, `/api/runs/${run.id}/cancel`);
    expect(abandoned.status).toBe(200);
    expect(await read()).toMatchObject({ status: "cancelled", question: { asked } });
  }, 30_000);

  it("runs the other tools of the step once, and ends", async () => {
    const turns = serveScripts({
      "You are asker": [
        () => [{ name: "log", arguments: { level: "info", message: "Half way" } }, ASK],
      ],
    });
    const runId = await launch(await seedAsker("asker"));
    await expectAsked(runId);
    expect(turns["You are asker"]).toHaveLength(1);
    const logged = (await runTranscript(runId)).filter((entry) =>
      JSON.stringify(entry).includes('"tool_call_response"'),
    );
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ role: "tool", parts: [{ is_error: false }] });
  });

  it("owes no output, which the run that goes on from the answer gives", async () => {
    const output = {
      schema: { type: "object", properties: { n: { type: "number" } }, required: ["n"] },
    };
    serveScripts({
      "You are asker": [() => ASK, () => ({ name: "output", arguments: { data: { n: 1 } } })],
    });
    const agentId = await seedAsker("asker", TOOLS, { output });
    const first = await launch(agentId);
    expect((await expectAsked(first)).result).toBeNull();
    const next = await launch(agentId, {
      previous_response_id: first,
      input: { message: "France" },
    });
    expect(await runEnded(next)).toMatchObject({ status: "success", result: { output: { n: 1 } } });
  });

  describe("continued with an ordinary input", () => {
    const opening = (entries: readonly TranscriptEntryBody[]) =>
      entries.filter((entry) => entry.kind === "message").slice(0, 3);
    const IN_MESSAGE = {
      role: "tool",
      parts: [
        {
          type: "tool_call_response",
          name: "ask_user",
          is_error: false,
          response: {
            content: [{ type: "text", text: "Answered by the message that follows." }],
            in_message: true,
          },
        },
      ],
    };

    it("goes on from the question, which the message answers", async () => {
      const turns = serveScripts({ "You are asker": [() => ASK, () => "In France, then."] });
      const agentId = await seedAsker("asker");
      const first = await launch(agentId);
      const call = callIn(await runTranscript((await expectAsked(first)).id));
      const next = await launch(agentId, {
        previous_response_id: first,
        input: { message: "France, of course" },
      });
      expect((await runEnded(next)).status).toBe("success");
      const [answer, ...task] = opening(await runTranscript(next));
      expect(answer).toMatchObject(IN_MESSAGE);
      expect(answer).toMatchObject({ parts: [{ id: call!.type === "tool_call" && call!.id }] });
      expect(task.map((entry) => entry.kind === "message" && entry.role)).toEqual([
        "system",
        "user",
      ]);
      const turn = turns["You are asker"]!.at(-1)!;
      expect(turn.results).toEqual(["Answered by the message that follows."]);
      const said = contentOf(turn, "user");
      expect(said).toContain("where you asked the question this message answers");
      expect(said).toContain("France, of course");
      expect(said).not.toContain("the application answered your calls");
      // The run that asked keeps its status.
      expect((await runEnded(first)).status).toBe("input_required");
    });

    it("by an inline run, whose prompt is the message", async () => {
      const turns = serveScripts({
        "Prepare the invoice": [() => ASK, () => "In France, then."],
      });
      const first = await launchInlineRun(ctx, "Prepare the invoice", selecting(TOOLS));
      await expectAsked(first);
      const next = await launchInlineRun(ctx, "France", selecting(TOOLS), {
        previous_response_id: first,
      });
      await runEnded(next);
      expect(opening(await runTranscript(next))[0]).toMatchObject(IN_MESSAGE);
      expect(contentOf(turns["Prepare the invoice"]!.at(-1)!, "user")).toContain(
        "where you asked the question this message answers: what to do now is at the end",
      );
    });
  });

  describe("answered by the run that launched it, with `start_run`", () => {
    /** The answer to the run the last result of `turn` names. */
    const answering = (answer: unknown) => (turn: Turn) => ({
      name: "start_run",
      arguments: {
        kind: "answer",
        previous_response_id: /run_[\w-]+/.exec(turn.results.at(-1)!)![0],
        answer,
      },
    });
    const succeeds = async (runId: string) =>
      expect(await runEnded(runId)).toMatchObject({ status: "success", error: null });

    it("a child of a published agent, by a run that asks nobody itself", async () => {
      const turns = serveScripts({
        "You are child": [() => ASK, () => "In France, then."],
        "You are parent": [starting(CHILD), answering("France"), () => "Done."],
      });
      await seedAsker("child");
      const parent = await launch(await seedAsker("parent", ["start_run"]));
      await succeeds(parent);
      const [asked, next] = await childrenOf(parent);
      await expectAsked(asked!.id);
      expect(next).toMatchObject({
        status: "success",
        previousRunId: asked!.id,
        rootRunId: parent,
        packageId: asked!.packageId,
        versionRef: asked!.versionRef,
        input: null,
      });
      const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
      expect(await openingAnswer(scope, next!.id)).toEqual({ answers: [{ text: "France" }] });
      const [asking, answered] = turns["You are parent"]!.at(-1)!.results.map(
        (text) => JSON.parse(text) as Record<string, unknown>,
      );
      expect(asking).toMatchObject({
        status: "input_required",
        done: true,
        question: { questions: QUESTIONS, how_to_answer: START_RUN_HOW_TO_ANSWER },
      });
      expect(answered).toMatchObject({
        id: next!.id,
        status: "success",
        result: { message: "In France, then." },
      });
      const { results } = turns["You are child"]!.at(-1)!;
      expect(results).toEqual(["Answered.\n1. Which country?\nWritten: France"]);
    });

    it("an inline child, which goes on under the prompt and manifest it had", async () => {
      const turns = serveScripts({
        "Do it inline": [() => ASK, () => "In France, then."],
        "You are parent": [
          starting({
            kind: "inline",
            prompt: "Do it inline",
            manifest: { display_name: "Counter", timeout: 100, ...selecting(["ask_user"]) },
          }),
          answering({ answers: [{ choices: ["France"] }] }),
          () => "Done.",
        ],
      });
      const parent = await launch(await seedAsker("parent", [...TOOLS, "start_run"]));
      await succeeds(parent);
      const [asked, next] = await childrenOf(parent);
      expect(next).toMatchObject({
        status: "success",
        previousRunId: asked!.id,
        agentName: asked!.agentName,
      });
      const { results, offered } = turns["Do it inline"]!.at(-1)!;
      expect(results).toEqual(["Answered.\n1. Which country?\nChosen: France"]);
      expect(offered).toEqual(turns["Do it inline"]![0]!.offered);
      const manifestOf = async (id: string | null) =>
        (await db.select().from(packages).where(eq(packages.id, id!)))[0]!.draftManifest as Record<
          string,
          unknown
        >;
      expect((await manifestOf(asked!.packageId)).timeout).toBe(100);
      // Its budget is what this run has left, never what the earlier one had.
      expect((await manifestOf(next!.packageId)).timeout).not.toBe(100);
    });

    it("by its next run, once the person answered that one", async () => {
      const turns = serveScripts({
        "You are child": [() => ASK, () => "In Canada, then."],
        "You are parent": [
          starting(CHILD),
          () => ASK,
          ({ results }) => answering("Canada")({ results: [results[0]!] } as Turn),
          () => "Done.",
        ],
      });
      await seedAsker("child");
      const parentAgent = await seedAsker("parent", [...TOOLS, "start_run"]);
      const first = await launch(parentAgent);
      await expectAsked(first);
      const second = await post(`/api/runs/${first}/answer`, {
        answers: [{ choices: ["Canada"] }],
      });
      await succeeds(second);
      const [asked, next] = await childrenOf(first, second);
      expect(asked!.originRunId).toBe(first);
      expect(next).toMatchObject({
        originRunId: second,
        rootRunId: second,
        previousRunId: asked!.id,
        status: "success",
      });
      expect(turns["You are parent"]!.at(-1)!.results.at(-1)).toContain("In Canada, then.");
    });

    it("each time it asks, once", async () => {
      const refused = Promise.withResolvers<string>();
      const first = answering("France");
      const turns = serveScripts({
        "You are child": [() => ASK, () => ASK, () => "Done, twice."],
        "You are parent": [
          starting(CHILD),
          first,
          ({ results }) => first({ results: [results[0]!] } as Turn),
          ({ results }) => {
            refused.resolve(results.at(-1)!);
            return answering("Canada")({ results: [results[1]!] } as Turn);
          },
          () => "Done.",
        ],
      });
      await seedAsker("child");
      const parent = await launch(await seedAsker("parent", ["start_run"]));
      await succeeds(parent);
      expect(await refused.promise).toContain("run_already_answered");
      const children = await childrenOf(parent);
      expect(children.map(({ status }) => status)).toEqual([
        "input_required",
        "input_required",
        "success",
      ]);
      expect(children[2]!.previousRunId).toBe(children[1]!.id);
      expect(turns["You are child"]!.at(-1)!.results).toEqual([
        "Answered.\n1. Which country?\nWritten: France",
        "Answered.\n1. Which country?\nWritten: Canada",
      ]);
    });
  });
});
