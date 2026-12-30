// SPDX-License-Identifier: Apache-2.0

/**
 * An agent given tools by the application that calls it: a run hands a call over, the next opens on
 * the application's result. The loops run in this process, and what they send is read as the model
 * receives it. The test mounts a door that passes the application's side as it is given.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import type { ClientTool } from "@appstrate/core/client-tools";
import { platformToolName } from "@appstrate/core/integration";
import type { AppstrateModule } from "@appstrate/core/module";
import { files, runs, transcriptEntries } from "@appstrate/db/schema";
import { requireAgent } from "../../../src/middleware/guards.ts";
import { requirePermission } from "../../../src/middleware/require-permission.ts";
import { SCOPED_PACKAGE_ROUTE } from "../../../src/routes/scoped-package-route.ts";
import { launchAgentRun } from "../../../src/services/request-run-launch.ts";
import type { ClientToolResult } from "../../../src/services/client-tool-results.ts";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import type { AppEnv } from "../../../src/types/index.ts";
import { getTestApp } from "../../helpers/app.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import {
  runEnded,
  scriptedRuns,
  scriptModel,
  seedScriptedModel,
} from "../../helpers/scripted-model.ts";
import { seedAgent, seedPublishedVersion, seedUpload } from "../../helpers/seed.ts";
import { runTranscriptRows } from "../../helpers/transcript.ts";
import {
  sentMessages,
  wireResponse,
  type WireAnswer,
} from "../../../../../packages/runner-pi/test/wire-answers.ts";

const PLATFORM = "@appstrate/platform";
const PROMPT = "Answer the question. Ask the user what you do not know.";
const CHILD_PROMPT = "Count the invoices.";
const ASK: ClientTool = {
  name: "ask_question",
  description: "Asks the user.",
  parameters: { type: "object", properties: { question: { type: "string" } } },
};
const OPEN: ClientTool = { name: "open_page", parameters: { type: "object" } };
const COUNTRY = { questions: [{ question: "Which country?" }] };
/** Of an agent that asks its person. */
const ASKER = { integrations_configuration: { [PLATFORM]: { tools: ["ask_user"] } } };
const HANDED = "provided by the application that launched this run";
const ANSWERED = "where the application answered your calls";

type LaunchBody = Parameters<typeof launchAgentRun>[1]["body"];
interface ApplicationLaunch {
  body?: LaunchBody;
  tools?: ClientTool[];
  results?: ClientToolResult[];
}

/** The launch of a route that speaks for the application. */
const applicationDoor: AppstrateModule = {
  manifest: { id: "application-door", name: "Application door", version: "1.0.0" },
  async init() {},
  createRouter: () =>
    new Hono<AppEnv>().post(
      `/api/agents/${SCOPED_PACKAGE_ROUTE}/run-as-application`,
      requirePermission("agents", "run"),
      requireAgent(),
      async (c) => {
        const { body = {}, tools = [], results = [] } = (await c.req.json()) as ApplicationLaunch;
        const { run } = await launchAgentRun(c, {
          agent: c.get("package"),
          version: undefined,
          body,
          launchedBy: "application",
          application: { tools, results },
        });
        return c.json(run, 201);
      },
    ),
};

const app = getTestApp({ modules: [applicationDoor] });

describe("client tools", () => {
  let ctx: TestContext;
  let agentId: string;
  let restoreSystemPackages: () => void;
  /** The requests of the application's runs, and of the runs those launched. */
  let bodies: string[];
  let childBodies: string[];

  scriptedRuns(() => restoreSystemPackages());

  beforeEach(async () => {
    await truncateAll();
    restoreSystemPackages = await installRuntimeBoundSystemPackages();
    ctx = await createTestContext({ orgSlug: "handed" });
    await setDefaultModel(ctx.orgId, await seedScriptedModel(ctx.orgId));
    agentId = await seedAssistant("assistant");
    bodies = [];
    childBodies = [];
  });

  async function seedAssistant(name: string, manifest: Record<string, unknown> = {}) {
    const id = `@${ctx.org.slug}/${name}`;
    await seedAgent({
      id,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftContent: PROMPT,
      draftManifest: {
        name: id,
        version: "1.0.0",
        type: "agent",
        timeout: 60,
        input: {
          schema: {
            type: "object",
            properties: { question: { type: "string" }, tone: { type: "string" } },
            required: ["question"],
          },
        },
        _meta: { "dev.appstrate/interaction": { message: { attachments: true } } },
        dependencies: { integrations: { [PLATFORM]: "^1.0.0" } },
        integrations_configuration: { [PLATFORM]: { tools: ["start_run"] } },
        ...manifest,
      },
    });
    await seedPublishedVersion(id, "1.0.0");
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, id);
    return id;
  }

  /** Plays `answers` to the application's runs in order, then "Done.". */
  function serve(...answers: WireAnswer[]) {
    scriptModel(async (body) => {
      const own = body.includes(PROMPT);
      const step = (own ? bodies : childBodies).push(body);
      const answer = own ? (answers[step - 1] ?? { text: "Done." }) : { text: "42 invoices." };
      return wireResponse("openai-completions", { id: String(step), ...answer });
    });
  }

  const post = (path: string, body: unknown) =>
    app.request(path, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const launch = (launched: ApplicationLaunch, agent = agentId) =>
    post(`/api/agents/${agent}/run-as-application`, launched);

  async function ended(res: Response) {
    expect(res.status, await res.clone().text()).toBe(201);
    const row = await runEnded(((await res.json()) as { id: string }).id);
    expect(row.error).toBeNull();
    expect(row.status).toBe("success");
    return row;
  }
  const turn = async (launched: ApplicationLaunch, agent = agentId) =>
    ended(await launch(launched, agent));

  const calls = (...named: [id: string, tool: ClientTool][]): WireAnswer => ({
    text: "Asking.",
    calls: named.map(([id, { name }]) => ({ id, name, arguments: { question: "Which?" } })),
  });
  /** A first run that hands `call_a` over. */
  const handOver = () => turn({ body: { input: { question: "Paint it." } }, tools: [ASK, OPEN] });

  const messages = (body: string) =>
    sentMessages(body).map((message) => JSON.parse(message) as Record<string, unknown>);
  const task = (body: string) =>
    JSON.stringify(messages(body).findLast(({ role }) => role === "user")!.content);
  const offered = (body: string) =>
    (JSON.parse(body) as { tools: { function: { name: string } }[] }).tools.map(
      (tool) => tool.function.name,
    );
  const refused = (param: string, message: string) => ({
    status: 400,
    body: { code: "invalid_request", param, detail: message },
  });
  async function refusal(res: Response) {
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }
  const noParameters = {
    status: 400,
    body: expect.objectContaining({ code: "answer_takes_no_parameters", param: "input" }),
  };

  it("opens the next run on the application's result, which the runs after it read too", async () => {
    serve(calls(["call_a", ASK]), { text: "Blue it is." }, { text: "Done again." });
    const first = await handOver();
    expect(first.clientTools).toEqual([ASK, OPEN]);
    expect(offered(bodies[0]!)).toEqual(expect.arrayContaining([ASK.name, OPEN.name]));
    expect(task(bodies[0]!)).toContain(
      `Calling \`ask_question\` or \`open_page\`, ${HANDED}, ends the run`,
    );

    const second = await turn({
      body: { previous_response_id: first.id },
      tools: [ASK],
      results: [{ callId: "call_a", output: "Blue." }],
    });
    expect(second.input).toBeNull();
    expect(second.previousRunId).toBe(first.id);
    const rows = (await runTranscriptRows(second.id)).filter(
      ({ entry }) => entry.kind === "message",
    );
    expect(rows[0]!.entry).toEqual({
      kind: "message",
      role: "tool",
      parts: [
        {
          type: "tool_call_response",
          id: "call_a",
          name: "ask_question",
          response: { content: [{ type: "text", text: "Blue." }] },
          is_error: false,
        },
      ],
    });
    expect(rows.map(({ entry }) => entry.kind === "message" && entry.role)).toEqual([
      "tool",
      "system",
      "user",
      "assistant",
    ]);

    // The conversation of run 1 as its model received it, its call, the result, then the task.
    const [one, two] = [messages(bodies[0]!), messages(bodies[1]!)];
    expect(two.slice(0, one.length)).toEqual(one);
    expect(two.slice(one.length, -1)).toMatchObject([
      {
        role: "assistant",
        tool_calls: [{ id: "call_a", function: { name: "ask_question" } }],
      },
      { role: "tool", tool_call_id: "call_a", content: "Blue." },
    ]);
    expect(two).toHaveLength(one.length + 3);
    expect(two.at(-1)!.role).toBe("user");
    expect(task(bodies[1]!)).toContain(`This run continues the conversation above, ${ANSWERED}`);
    expect(task(bodies[1]!)).toContain(`Calling \`ask_question\`, ${HANDED}, ends the run`);
    expect(task(bodies[1]!)).not.toContain("## User Input");

    await turn({ body: { previous_response_id: second.id, input: { question: "And?" } } });
    const three = messages(bodies[2]!);
    expect(three.slice(0, two.length)).toEqual(two);
    expect(three.slice(two.length)).toMatchObject([
      { role: "assistant", content: "Blue it is." },
      { role: "user" },
    ]);
    expect(three).toHaveLength(two.length + 2);
    expect(task(bodies[2]!)).not.toContain(ANSWERED);
    expect(task(bodies[2]!)).not.toContain(HANDED);
  });

  it("gives every result, in the order of the calls, before the message sent with them", async () => {
    serve(calls(["call_a", ASK], ["call_b", OPEN]));
    const first = await handOver();
    const second = await turn({
      body: { previous_response_id: first.id, message: { text: "In June?" } },
      results: [
        { callId: "call_b", output: "opened" },
        { callId: "call_a", output: "Blue." },
      ],
    });
    expect(second).toMatchObject({ message: { text: "In June?", files: [] }, input: null });
    expect(second.clientTools).toEqual([]);
    expect(messages(bodies[1]!).slice(-3)).toMatchObject([
      { role: "tool", tool_call_id: "call_a", content: "Blue." },
      { role: "tool", tool_call_id: "call_b", content: "opened" },
      { role: "user" },
    ]);
    expect(task(bodies[1]!)).toContain("In June?");
    expect(task(bodies[1]!)).toContain(ANSWERED);
  });

  it("asks for nothing beside the results, and takes no parameter with them", async () => {
    const required = { message: { required: true } };
    const agent = await seedAssistant("strict", {
      _meta: { "dev.appstrate/interaction": required },
    });
    serve(calls(["call_a", ASK]));
    const opening = { message: { text: "Hello" }, input: { question: "Paint it." } };
    const first = await turn({ body: opening, tools: [ASK] }, agent);
    const results = [{ callId: "call_a", output: "Blue." }];
    const settings = await app.request(`/api/agents/${agent}/input-settings`, {
      method: "PUT",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ values: { tone: "dry" }, locked_fields: [] }),
    });
    expect(settings.status, await settings.text()).toBe(200);
    const body = { previous_response_id: first.id };
    for (const beside of [{ input: opening.input }, opening]) {
      expect(await refusal(await launch({ body: { ...body, ...beside }, results }, agent))).toEqual(
        noParameters,
      );
    }
    expect(await turn({ body, results }, agent)).toMatchObject({ message: null, input: null });
  });

  it("refuses results that do not answer exactly the calls handed over, and launches nothing", async () => {
    serve(calls(["call_a", ASK], ["call_b", OPEN]), { text: "Done." });
    const first = await handOver();
    const a = { callId: "call_a", output: "Blue." };
    const b = { callId: "call_b", output: "opened" };
    const unknown = (id: string) =>
      refused("input", `No tool call found for function call output with call_id ${id}.`);
    const missing = (id: string) =>
      refused("input", `No tool output found for function call ${id}.`);
    const body = { previous_response_id: first.id };
    for (const [launched, expected] of [
      [{ body, results: [a] }, missing("call_b")],
      // A message does not stand for the results.
      [{ body: { ...body, message: { text: "Well?" } } }, missing("call_a")],
      [{ body, results: [a, b, { callId: "call_x", output: "" }] }, unknown("call_x")],
      [{ body, results: [a, b, b] }, unknown("call_b")],
      // Without a run to continue, no call waits for a result.
      [{ body: { input: { question: "Well?" } }, results: [a] }, unknown("call_a")],
    ] as const) {
      expect(await refusal(await launch(launched as ApplicationLaunch))).toMatchObject(expected);
    }
    const large = { callId: "call_a", output: "x".repeat(512 * 1024) };
    const { status, body: problem } = await refusal(await launch({ body, results: [large, b] }));
    expect({ status, param: problem.param }).toEqual({ status: 400, param: "input" });
    expect(await db.$count(runs)).toBe(1);

    // Answered once, the calls of the run before the last one wait for nothing.
    const second = await turn({ body, results: [a, b] });
    const late = { body: { previous_response_id: second.id }, results: [a] };
    expect(await refusal(await launch(late))).toMatchObject(unknown("call_a"));
  });

  it("takes no result for a run that did not succeed, and is owed none", async () => {
    serve(calls(["call_a", ASK]));
    const first = await handOver();
    await db.update(runs).set({ status: "failed", error: "x" }).where(eq(runs.id, first.id));
    const body = { previous_response_id: first.id, input: { question: "Again?" } };
    const res = await launch({ body, results: [{ callId: "call_a", output: "Blue." }] });
    expect(res.status).toBe(400);
    await turn({ body });
  });

  it("lets another door continue the run without a result, by a new request", async () => {
    serve(calls(["call_a", ASK]));
    const first = await handOver();
    const from = (body: LaunchBody) =>
      post(`/api/agents/${agentId}/run`, { previous_response_id: first.id, ...body });
    for (const body of [{}, { message: { text: "Go on." } }]) {
      expect(await refusal(await from(body))).toMatchObject({
        status: 400,
        body: { code: "validation_failed", errors: [{ field: "input.question" }] },
      });
    }
    const second = await ended(await from({ input: { question: "Never mind?" } }));
    expect(second.clientTools).toBeNull();
    expect(offered(bodies[1]!)).not.toContain(ASK.name);
    expect(task(bodies[1]!)).not.toContain(ANSWERED);
    // The model is told that its call has no result, in the platform's words.
    expect(messages(bodies[1]!).at(-2)).toMatchObject({ role: "tool", tool_call_id: "call_a" });
  });

  it("succeeds without the output of an agent that declares one, until the call is answered", async () => {
    const output = {
      schema: { type: "object", properties: { n: { type: "number" } }, required: ["n"] },
    };
    const agent = await seedAssistant("structured", { output });
    serve(calls(["call_a", ASK]), {
      calls: [{ id: "call_o", name: "output", arguments: { data: { n: 1 } } }],
    });
    const first = await turn({ body: { input: { question: "n?" } }, tools: [ASK] }, agent);
    expect(first.result).toBeNull();
    const second = await turn(
      {
        body: { previous_response_id: first.id },
        results: [{ callId: "call_a", output: "1" }],
      },
      agent,
    );
    expect(second.result).toMatchObject({ output: { n: 1 } });
  });

  /** A run of a new agent that asks its question, beside a call of the application's when `painting`. */
  async function asks(name: string, painting: boolean) {
    const agent = await seedAssistant(name, ASKER);
    const paint = { id: "call_a", name: ASK.name, arguments: { question: "Which?" } };
    const question = { id: "call_q", name: "ask_user", arguments: COUNTRY };
    serve({ calls: painting ? [paint, question] : [question] });
    const tools = painting ? [ASK] : [];
    const res = await launch({ body: { input: { question: "Paint it." } }, tools }, agent);
    expect(res.status, await res.clone().text()).toBe(201);
    const run = await runEnded(((await res.json()) as { id: string }).id);
    expect(run).toMatchObject({ status: "input_required", error: null });
    return { agent, id: run.id };
  }
  const PAINTED = { callId: "call_a", output: "Blue." };
  const REPLIED = { callId: "call_q", output: "France" };
  const FRANCE = { message: { text: "France" } };

  it("answers the calls and the question of a run that ended on both, by results and a message", async () => {
    const { agent, id } = await asks("asker", true);
    const body = { previous_response_id: id };
    const input = { question: "Paint it twice." };

    // The results of the calls answer no question, and parameters answer nothing.
    for (const beside of [{}, { input }]) {
      const alone = await launch({ body: { ...body, ...beside }, results: [PAINTED] }, agent);
      expect(await refusal(alone)).toMatchObject({
        status: 400,
        body: { code: "answer_required", param: "message" },
      });
    }
    for (const launched of [
      { body: { ...body, ...FRANCE, input }, results: [PAINTED] },
      { body: { ...body, input }, results: [PAINTED, REPLIED] },
    ]) {
      expect(await refusal(await launch(launched, agent))).toEqual(noParameters);
    }
    for (const launched of [{ body: { ...body, ...FRANCE } }, { body, results: [REPLIED] }]) {
      expect(await refusal(await launch(launched, agent))).toMatchObject(
        refused("input", "No tool output found for function call call_a."),
      );
    }
    expect(await db.$count(runs)).toBe(1);

    await turn({ body: { ...body, ...FRANCE }, results: [PAINTED] }, agent);
    expect(messages(bodies[1]!).slice(-3)).toMatchObject([
      { role: "tool", tool_call_id: "call_a", content: "Blue." },
      {
        role: "tool",
        tool_call_id: "call_q",
        content: "Answered by the message that follows.",
      },
      { role: "user" },
    ]);
    expect(task(bodies[1]!)).toContain(
      `${ANSWERED} and you asked the question this message answers`,
    );

    // Another door owes no result, and answers the question all the same: the first answer gone, the
    // run waits again.
    await db.delete(runs).where(eq(runs.previousRunId, id));
    await ended(await post(`/api/agents/${agent}/run`, { ...body, ...FRANCE }));
    expect(task(bodies[2]!)).toContain("where you asked the question this message answers");
    expect(task(bodies[2]!)).not.toContain(ANSWERED);
  });

  it("takes the output of the question for its reply, a message with it or not, and no parameter", async () => {
    const { agent, id } = await asks("asker", false);
    const body = { previous_response_id: id };
    const input = { question: "Paint it twice." };
    const withInput = await launch({ body: { ...body, input }, results: [REPLIED] }, agent);
    expect(await refusal(withInput)).toEqual(noParameters);
    const said = { ...body, message: { text: "In June." } };
    expect(await turn({ body: said, results: [REPLIED] }, agent)).toMatchObject({
      message: { text: "In June." },
      input: null,
    });
    const [reply, request] = messages(bodies[1]!).slice(-2);
    expect(reply).toMatchObject({ role: "tool", tool_call_id: "call_q" });
    expect(reply!.content).toContain("Written: France");
    expect(JSON.stringify(request!.content)).toContain("In June.");
  });

  it("says on the run that asked how its question was answered beside results", async () => {
    const { agent, id } = await asks("asker", true);
    for (const [said, results, answer] of [
      [{}, [PAINTED, REPLIED], { answers: [{ text: "France" }] }],
      [FRANCE, [PAINTED], { in_message: true }],
    ] as const) {
      // The run that answered gone, the one that asked waits again.
      await db.delete(runs).where(eq(runs.previousRunId, id));
      await turn({ body: { previous_response_id: id, ...said }, results: [...results] }, agent);
      const res = await app.request(`/api/runs/${id}`, { headers: authHeaders(ctx) });
      const { question } = (await res.json()) as { question: { answer: unknown } };
      expect(question.answer).toEqual(answer);
    }
  });

  it("takes an answer sent again after a failure, its files by name and content", async () => {
    const { agent, id } = await asks("asker", true);
    const upload = (name = "map.txt", text = "France") => seedUpload(ctx, { name, text });
    const send = async (
      { text = "This country", files: uris = [] }: { text?: string; files?: string[] },
      output = PAINTED.output,
    ) =>
      launch(
        {
          body: { previous_response_id: id, message: { text, files: uris } },
          results: [{ ...PAINTED, output }],
        },
        agent,
      );
    scriptModel(async () => Response.json({ error: { message: "Down" } }, { status: 400 }));
    const fails = async (res: Response) => {
      expect(res.status, await res.clone().text()).toBe(201);
      const run = await runEnded(((await res.json()) as { id: string }).id);
      expect(run.status).toBe("failed");
      return run.id;
    };
    const first = await fails(await send({ files: [await upload()] }));
    const another = [
      await send({ files: [await upload("map.txt", "Spain")] }),
      await send({ files: [await upload("plan.txt")] }),
      await send({ files: [await upload(), await upload()] }),
      await send({}),
      await send({ text: "That country", files: [await upload()] }),
      await send({ files: [await upload()] }, "Red."),
    ];
    for (const res of another) {
      expect(await refusal(res)).toMatchObject({
        status: 409,
        body: { code: "run_already_answered", answered_by_run_id: first },
      });
    }
    // An upload sent again is another one, stored under another address.
    await fails(await send({ files: [await upload()] }));
    // What the first one held is not known any more: nothing says that it is the same.
    await db.delete(files).where(eq(files.runId, first));
    expect(await refusal(await send({ files: [await upload()] }))).toMatchObject({
      status: 409,
      body: { code: "run_already_answered" },
    });
  });

  it("gives the tools to no child run", async () => {
    serve({
      calls: [
        {
          id: "call_c",
          name: platformToolName("start_run"),
          arguments: {
            kind: "inline",
            manifest: { display_name: "Counter" },
            prompt: CHILD_PROMPT,
          },
        },
      ],
    });
    const root = await handOver();
    expect(offered(bodies[0]!)).toContain(ASK.name);
    expect(childBodies).toHaveLength(1);
    expect(childBodies[0]).not.toContain(ASK.name);
    const [child] = await db.select().from(runs).where(eq(runs.originRunId, root.id));
    expect(child!.clientTools).toBeNull();
  });

  it("serves the tools with the run, and refuses to replay it, or one opened on results", async () => {
    serve(calls(["call_a", ASK]), { text: "Blue it is." });
    const first = await handOver();
    const second = await turn({
      body: { previous_response_id: first.id },
      results: [{ callId: "call_a", output: "Blue." }],
    });
    expect(second.clientTools).toEqual([]);
    const res = await app.request(`/api/runs/${first.id}`, { headers: authHeaders(ctx) });
    expect(((await res.json()) as Record<string, unknown>).client_tools).toEqual([ASK, OPEN]);
    for (const { id } of [first, second]) {
      expect(
        await refusal(await post(`/api/agents/${agentId}/run`, { rerun_from: id })),
      ).toMatchObject({ status: 409, body: { code: "run_has_client_tools" } });
    }
  });

  it("changes neither the row, the transcript nor the prompt of a run without them", async () => {
    serve();
    const input = { question: "How much in June?" };
    const plain = await ended(await post(`/api/agents/${agentId}/run`, { input }));
    const declaredNone = await turn({ body: { input } });
    expect(plain.clientTools).toBeNull();
    expect(declaredNone.clientTools).toBeNull();
    for (const { id } of [plain, declaredNone]) {
      const entries = await db
        .select()
        .from(transcriptEntries)
        .where(eq(transcriptEntries.runId, id));
      expect(entries.some(({ entry }) => entry.kind === "message" && entry.role === "tool")).toBe(
        false,
      );
    }
    for (const body of bodies) {
      expect(body).not.toContain(HANDED);
      expect(body).not.toContain(ANSWERED);
    }
    expect(offered(bodies[0]!)).toEqual(offered(bodies[1]!));
  });
});
