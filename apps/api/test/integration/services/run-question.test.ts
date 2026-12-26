// SPDX-License-Identifier: Apache-2.0

/**
 * An agent that asks the person its run acts for (`ask_user`), out of the chat: which runs are given
 * the tool, how one ends on it, and what the run that continues it opens on. The loops run in this
 * process on a scripted model, whose requests are read as it receives them.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import { runs } from "@appstrate/db/schema";
import { PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { ASK_USER_TOOL } from "../../../src/services/run-question.ts";
import { triggerScheduledRun } from "../../../src/services/scheduler.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import { actingSuite, serveScripts, type Turn } from "../../helpers/acting-agent.ts";
import { getTestApp } from "../../helpers/app.ts";
import { authHeaders, type TestContext } from "../../helpers/auth.ts";
import { db } from "../../helpers/db.ts";
import { launchInlineRun, runEnded } from "../../helpers/scripted-model.ts";
import { seedAgent, seedApiKey, seedPublishedVersion, seedSchedule } from "../../helpers/seed.ts";
import { insertToolBlocks, policyTarget } from "../../helpers/tool-policy.ts";
import { runTranscript } from "../../helpers/transcript.ts";

const app = getTestApp();
const QUESTIONS = [
  { question: "Which country?", choices: [{ label: "France" }, { label: "Canada" }] },
];
const ASK = { name: "ask_user", arguments: { questions: QUESTIONS } };
const TOOLS = ["log", "ask_user"];

type Selection = readonly string[] | "*" | null;
const selecting = (tools: Selection) => ({
  dependencies: { integrations: { [PLATFORM_INTEGRATION_ID]: "*" } },
  ...(tools ? { integrations_configuration: { [PLATFORM_INTEGRATION_ID]: { tools } } } : {}),
});

describe("an agent that asks a question", () => {
  const suite = actingSuite();
  let ctx: TestContext;
  beforeEach(() => {
    ctx = suite.owner;
  });

  /** An agent whose prompt says `You are <name>.`, taking a `message`. */
  async function seedAsker(
    name: string,
    tools: Selection = TOOLS,
    manifest: Record<string, unknown> = {},
  ) {
    const id = `@${ctx.org.slug}/${name}`;
    await seedAgent({
      id,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      homeSpaceId: ctx.defaultSpaceId,
      draftContent: `You are ${name}.`,
      draftManifest: {
        name: id,
        version: "1.0.0",
        type: "agent",
        input: { schema: { type: "object", properties: { message: { type: "string" } } } },
        ...selecting(tools),
        ...manifest,
      },
    });
    await seedPublishedVersion(id, "1.0.0");
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, id);
    return id;
  }

  const post = (agentId: string, body: unknown, headers = authHeaders(ctx)) =>
    app.request(`/api/agents/${agentId}/run`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  async function launched(response: Response) {
    expect(response.status, await response.clone().text()).toBe(201);
    return ((await response.json()) as { id: string }).id;
  }
  const launch = async (agentId: string, body: Record<string, unknown> = { input: {} }) =>
    launched(await post(agentId, body));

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

    it("launched with an API key", async () => {
      serveScripts({ "You are asker": [() => ASK] });
      const agentId = await seedAsker("asker");
      const key = await seedApiKey({
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
        spaceId: ctx.defaultSpaceId,
        scopes: ["agents:read", "agents:run"],
      });
      const headers = { Authorization: `Bearer ${key.rawKey}` };
      await expectAsked(await launched(await post(agentId, { input: {} }, headers)));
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
        "You are parent": [
          () => ({
            name: "start_run",
            arguments: { kind: "agent", scope: `@${ctx.org.slug}`, name: "child" },
          }),
          () => "Done.",
        ],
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
      const start = (prompt: string, manifest: Record<string, unknown>) => () => ({
        name: "start_run",
        arguments: { kind: "inline", prompt, manifest: { display_name: "Child", ...manifest } },
      });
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
      const children = await db.select().from(runs).where(eq(runs.originRunId, parent));
      const byStatus = (status: string) => children.find((run) => run.status === status)!.id;
      await expectWithout(byStatus("success"), turns, "Inherit all");
      await expectAsked(byStatus("input_required"));
    });
  });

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
      // The run that asked keeps its status, and can be continued again.
      expect((await runEnded(first)).status).toBe("input_required");
      const other = await launch(agentId, {
        previous_response_id: first,
        input: { message: "Canada" },
      });
      await runEnded(other);
      expect(opening(await runTranscript(other))[0]).toMatchObject(IN_MESSAGE);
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

    it("by the run that launched it", async () => {
      await seedAsker("child");
      const at = { kind: "agent", scope: `@${ctx.org.slug}`, name: "child" };
      const turns = serveScripts({
        "You are child": [() => ASK, () => "In France, then."],
        "You are parent": [
          () => ({ name: "start_run", arguments: at }),
          ({ results }) => ({
            name: "start_run",
            arguments: {
              ...at,
              previous_response_id: /run_[\w-]+/.exec(results.at(-1)!)![0],
              input: { message: "France" },
            },
          }),
          () => "Done.",
        ],
      });
      const parent = await launch(await seedAsker("parent", ["start_run"]));
      expect((await runEnded(parent)).status).toBe("success");
      const children = await db.select().from(runs).where(eq(runs.originRunId, parent));
      const next = children.find((run) => run.previousRunId !== null)!;
      expect(next.status).toBe("success");
      expect(opening(await runTranscript(next.id))[0]).toMatchObject(IN_MESSAGE);
      expect(turns["You are parent"]!.at(-1)!.results.at(-1)).toContain("In France, then.");
    });
  });
});
