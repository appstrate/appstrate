// SPDX-License-Identifier: Apache-2.0

/**
 * What a run that continues another sends its model: both runs launched through the route, their
 * loops in this process, the requests read as the provider receives them, on each of the five
 * wire formats. A provider caches a request by its exact prefix, so what a turn sends again is
 * compared as bytes.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { and, eq, gt } from "drizzle-orm";
import { _resetCacheForTesting as resetEnvCache } from "@appstrate/env";
import { orgModels, runs, transcriptEntries } from "@appstrate/db/schema";
import { platformToolName } from "@appstrate/core/integration";
import {
  inProcessRunTransport,
  setInProcessRunTransport,
} from "../../../src/services/run-launcher/run-transport.ts";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import {
  deletePinnedSlotById,
  listPinnedSlots,
  upsertPinned,
} from "../../../src/services/state/package-persistence.ts";
import { getTestApp } from "../../helpers/app.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { withEnv } from "../../helpers/env.ts";
import { waitForRunPipelineSettled } from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { hang, runEnded, scriptModel } from "../../helpers/scripted-model.ts";
import {
  seedAgent,
  seedOrgModel,
  seedOrgModelProviderKey,
  seedPublishedVersion,
  seedUpload,
} from "../../helpers/seed.ts";
import { runTranscriptRows } from "../../helpers/transcript.ts";
import {
  sentMessages,
  sentOpening,
  wireResponse,
  type WireAnswer,
  type WireCall,
  type WireFormat,
} from "../../../../../packages/runner-pi/test/wire-answers.ts";
import { PLATFORM_WRITER } from "../../../src/services/assistant/lock.ts";

const app = getTestApp();

const PLATFORM = "@appstrate/platform";
const PROMPT = "Answer the question. Keep a checkpoint of what you did.";
const CHILD_PROMPT = "Count the invoices.";

const FORMATS = [
  {
    format: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    otherModel: "claude-opus-5-5",
  },
  {
    format: "openai-responses",
    provider: "openai",
    model: "gpt-6-sol",
    otherModel: "gpt-5.6-sol",
  },
  {
    format: "openai-completions",
    provider: "deepseek",
    model: "deepseek-flash",
    otherModel: "deepseek-v4-pro",
  },
  {
    format: "mistral-conversations",
    provider: "mistral",
    model: "zai-glm-5-4",
    otherModel: "mistral-medium-2604",
  },
  {
    format: "google-generative-ai",
    provider: "google",
    model: "gemini-4-hydrogen",
    otherModel: "gemini-3.8-flash",
  },
] as const satisfies ReadonlyArray<{ format: WireFormat } & Record<string, string>>;

/** What the model answers a request of the conversation, or of the child run it launched. */
type Script = (request: {
  body: string;
  /** From 1, over the runs of the test. */
  step: number;
  signal: AbortSignal;
}) => WireAnswer | Response | Promise<WireAnswer | Response>;

describe.each(FORMATS)("a continued run, on $format", ({ format, provider, model, otherModel }) => {
  let ctx: TestContext;
  let agentId: string;
  let modelId: string;
  let restoreSystemPackages: () => void;
  let transport: ReturnType<typeof inProcessRunTransport>;
  /** The requests of the conversation's own runs. */
  let bodies: string[];

  beforeEach(async () => {
    await truncateAll();
    restoreSystemPackages = await installRuntimeBoundSystemPackages();
    ctx = await createTestContext({ orgSlug: "continued" });
    modelId = await seedModel(model);
    await setDefaultModel(ctx.orgId, modelId);
    agentId = await seedAssistant("assistant");
    transport = inProcessRunTransport();
    bodies = [];
  });

  afterEach(async () => {
    await waitForRunPipelineSettled();
    setInProcessRunTransport(transport);
    restoreSystemPackages();
  });

  async function seedModel(id: string, over: Partial<typeof orgModels.$inferInsert> = {}) {
    const key = await seedOrgModelProviderKey({ orgId: ctx.orgId, providerId: provider });
    const row = await seedOrgModel({
      orgId: ctx.orgId,
      configId: key.configId!,
      modelId: id,
      reasoning: true,
      contextWindow: 200_000,
      maxTokens: 8_000,
      enabled: true,
      ...over,
    });
    return row.id;
  }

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
            properties: {
              question: { type: "string" },
              attachment: { type: "string", format: "uri", contentMediaType: "text/plain" },
            },
          },
        },
        dependencies: { integrations: { [PLATFORM]: "^1.0.0" } },
        integrations_configuration: { [PLATFORM]: { tools: ["start_run", "pin", "log"] } },
        ...manifest,
      },
    });
    await seedPublishedVersion(id, "1.0.0");
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, id);
    return id;
  }

  /** Answers the conversation's requests with `script`, those of a child run with `child`. */
  function serve(script: Script, child: Script = () => ({ text: "42 invoices." })) {
    scriptModel(async (body, signal) => {
      // The conversation's requests quote the child's prompt, in the call that launches it.
      const own = body.includes(PROMPT);
      const step = own ? bodies.push(body) : 0;
      const answer = await (own ? script : child)({ body, step, signal });
      return answer instanceof Response
        ? answer
        : wireResponse(format, { id: String(step), ...answer });
    });
  }

  /** Plays `answers` in order, then "Done.". */
  const play =
    (...answers: WireAnswer[]): Script =>
    ({ step }) =>
      answers[step - 1] ?? { text: "Done." };

  async function launch(
    question: string,
    {
      previous,
      agent = agentId,
      attachment,
      model: override,
    }: { previous?: string; agent?: string; attachment?: string; model?: string } = {},
  ): Promise<string> {
    const res = await app.request(`/api/agents/${agent}/run`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({
        input: { question, ...(attachment ? { attachment } : {}) },
        ...(previous ? { previous_response_id: previous } : {}),
        ...(override ? { modelId: override } : {}),
      }),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  async function turn(question: string, options: Parameters<typeof launch>[1] = {}) {
    const id = await launch(question, options);
    const row = await runEnded(id);
    expect(row.error).toBeNull();
    return id;
  }

  /** A run that does not succeed; its row. */
  async function brokenTurn(question: string, end?: (runId: string) => Promise<void>) {
    const id = await launch(question);
    await end?.(id);
    return runEnded(id);
  }

  const cancel = async (runId: string) => {
    const res = await app.request(`/api/runs/${runId}/cancel`, {
      method: "POST",
      headers: authHeaders(ctx),
    });
    expect(res.ok, await res.text()).toBe(true);
  };

  /** The answer up to its frame that holds `last`, then silence until the caller goes away. */
  function cutAfter(last: string, answer: WireAnswer, signal: AbortSignal): Response {
    const full = wireResponse(format, answer);
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        const text = await full.text();
        const at = text.indexOf(last);
        const frameEnd = /(?:\r?\n){2}/.exec(text.slice(at))!;
        const end = at + frameEnd.index + frameEnd[0].length;
        controller.enqueue(new TextEncoder().encode(text.slice(0, end)));
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      },
    });
    return new Response(body, { headers: full.headers });
  }

  const upload = (text: string) => seedUpload(ctx, { name: "facts.txt", text });

  /** The new turn's message, as the model reads it. */
  const newest = (body: string): string => {
    const users = sentMessages(body)
      .map(
        (message) =>
          JSON.parse(message) as {
            role?: string;
            content?: string | Array<{ text?: string }>;
            parts?: Array<{ text?: string }>;
          },
      )
      .filter(({ role }) => role === "user");
    const { parts = [], content = parts } = users.at(-1)!;
    return typeof content === "string" ? content : content.map(({ text }) => text).join("");
  };

  /** Runs a turn, then one that continues it; the last request of the first, the first of the next. */
  async function acrossTurns(options: Parameters<typeof launch>[1] = {}) {
    const first = await turn("How much in June?", options);
    const last = bodies.at(-1)!;
    const count = bodies.length;
    const second = await turn("And in July?", {
      ...options,
      attachment: undefined,
      previous: first,
    });
    return { first, second, last, next: bodies[count]! };
  }

  function expectReused(last: string, next: string) {
    expect(sentOpening(next)).toEqual(sentOpening(last));
    const before = sentMessages(last);
    expect(sentMessages(next).slice(0, before.length)).toEqual(before);
  }

  /** Every call answered right after it, once; no result without its call; no reasoning alone. */
  function expectAccepted(body: string) {
    type Item = Record<string, any>;
    const messages = sentMessages(body).map((message) => JSON.parse(message) as Item);
    let owed: string[] = [];
    const settle = (ids: string[]) => {
      for (const id of ids) expect(owed).toContain(id);
      owed = owed.filter((id) => !ids.includes(id));
    };
    for (const [at, message] of messages.entries()) {
      if (format === "openai-responses") {
        if (message.type === "function_call_output") settle([message.call_id]);
        else if (message.type === "function_call") owed.push(message.call_id);
        else expect(owed).toEqual([]);
        if (message.type === "reasoning") {
          const follower = messages[at + 1];
          expect(follower?.type === "function_call" || follower?.role === "assistant").toBe(true);
        }
        continue;
      }
      const blocks: Item[] =
        message.parts ?? (Array.isArray(message.content) ? message.content : []);
      const results =
        message.role === "tool"
          ? [message.tool_call_id]
          : blocks
              .filter(({ type, functionResponse }) => type === "tool_result" || functionResponse)
              .map((block) => block.tool_use_id ?? block.functionResponse.id);
      if (results.length > 0) settle(results);
      else expect(owed).toEqual([]);
      owed.push(
        ...(message.tool_calls ?? []).map(({ id }: Item) => id),
        ...blocks.filter(({ type }) => type === "tool_use").map(({ id }) => id),
        ...blocks.flatMap(({ functionCall }) => (functionCall ? [functionCall.id] : [])),
      );
      if (message.role === "assistant" || message.role === "model") {
        expect(message.content?.length || message.tool_calls?.length || blocks.length).toBeTruthy();
        const newest = blocks.at(-1);
        const follows =
          message.tool_calls?.length || !(newest?.type === "thinking" || newest?.thought);
        expect(follows).toBeTruthy();
      }
    }
    expect(owed).toEqual([]);
  }

  const call = (id: string, name: string, args: unknown): WireCall => ({
    id,
    name,
    arguments: args,
  });
  const pin = platformToolName("pin");
  const log = platformToolName("log");
  const startRun = platformToolName("start_run");

  describe("sends again, byte for byte, the last request of the turn before", () => {
    it("after an answer", async () => {
      serve(play({ reasoning: "I know it.", text: "12 in June." }));
      const { last, next } = await acrossTurns();
      expectReused(last, next);
      expectAccepted(next);
      expect(sentMessages(next).join()).toContain("12 in June.");
      expect(newest(next)).toContain("`And in July?`");
    });

    it("after a tool call, whatever the order of its arguments", async () => {
      serve(
        play(
          {
            reasoning: "I log it.",
            calls: [call("c1", log, '{"message":"June","level":"info","zeta":{"b":1,"a":2}}')],
          },
          { text: "Logged." },
        ),
      );
      const { last, next } = await acrossTurns();
      expect(last).toContain("zeta");
      expectReused(last, next);
      expectAccepted(next);
    });

    it("after parallel calls", async () => {
      serve(
        play({
          reasoning: "Both at once.",
          text: "Reading.",
          calls: [
            call("c1", startRun, {
              kind: "inline",
              manifest: { display_name: "Counter" },
              prompt: CHILD_PROMPT,
            }),
            call("c2", log, { message: "second", level: "info" }),
          ],
        }),
      );
      const { last, next } = await acrossTurns();
      expect(last).toContain("42 invoices.");
      expectReused(last, next);
      expectAccepted(next);
    });

    // Gemini sends a call's arguments as one object: the limit never cuts them.
    it.skipIf(format === "google-generative-ai")(
      "after a call the output limit cut, which the model made again",
      async () => {
        serve(
          play(
            {
              reasoning: "A long note.",
              text: "Noting.",
              calls: [call("c1", log, '{"message":"June had tw')],
              cut: true,
            },
            { calls: [call("c2", log, { message: "June", level: "info" })] },
          ),
        );
        const { last, next } = await acrossTurns();
        expect(last).toContain("output token limit");
        expectReused(last, next);
        expectAccepted(next);
      },
    );

    it.each([
      ["a file read by URI", 200],
      ["a large text result", 400_000],
    ])("after %s", async (_case, size) => {
      serve(({ body, step }) => {
        if (step !== 1) return { text: "Read." };
        const uri = /appstrate:\/\/run-input\/[\w.-]+/.exec(body)![0];
        return { calls: [call("c1", "read_resource", { uri })] };
      });
      const { last, next } = await acrossTurns({
        attachment: await upload("June: 12 invoices.\n".repeat(size / 20)),
      });
      expect(last).toContain("June: 12 invoices.");
      expectReused(last, next);
      expectAccepted(next);
      expect(newest(next)).toMatch(/\*\*facts\.txt\*\* .*, given back from an earlier run/);
    });

    it("after the end of the child runs it waited for", async () => {
      const over = Promise.withResolvers<void>();
      serve(
        ({ step }) => {
          if (step === 1) {
            return {
              calls: ["c1", "c2"].map((id) =>
                call(id, startRun, {
                  kind: "inline",
                  manifest: { display_name: "Counter" },
                  prompt: CHILD_PROMPT,
                  wait: false,
                }),
              ),
            };
          }
          if (step === 2) over.resolve();
          return { text: step === 2 ? "I wait." : "Told." };
        },
        async () => {
          await over.promise;
          return { text: "42 invoices." };
        },
      );
      const { last, next } = await acrossTurns();
      expect(last).toContain("42 invoices.");
      expectReused(last, next);
      expectAccepted(next);
    });

    it("after a turn that wrote its checkpoint, which the next is not told again", async () => {
      serve(
        play(
          { calls: [call("c1", pin, { key: "checkpoint", content: { month: "June" } })] },
          { text: "Kept." },
        ),
      );
      const { last, next } = await acrossTurns();
      expectReused(last, next);
      expect(newest(next)).not.toContain("## Checkpoint");
    });
  });

  describe("goes on from a turn that did not finish", () => {
    const CANCELLED = "The previous run was cancelled before it ended";

    it("cancelled between a call and its result, its child runs alive", async () => {
      const calling = Promise.withResolvers<void>();
      serve(
        ({ step }) =>
          step === 1
            ? {
                reasoning: "I ask another run.",
                calls: [
                  call("c1", log, { message: "Asking.", level: "info" }),
                  call("c2", startRun, {
                    kind: "inline",
                    manifest: { display_name: "Counter" },
                    prompt: CHILD_PROMPT,
                  }),
                ],
              }
            : { text: "Again." },
        ({ signal }) => {
          calling.resolve();
          return hang(signal);
        },
      );
      const first = await brokenTurn("How much in June?", async (id) => {
        await calling.promise;
        await cancel(id);
      });
      expect(first.status).toBe("cancelled");
      await turn("And in July?", { previous: first.id });
      const [last, next] = [bodies[0]!, bodies[1]!];
      expectReused(last, next);
      expectAccepted(next);
      expect(next).toContain("Asking.");
      expect(newest(next)).toContain(CANCELLED);
    });

    it("cancelled while the model was writing: its text is kept, its call is not", async () => {
      const writing = Promise.withResolvers<void>();
      serve(({ step, signal }) => {
        if (step > 1) return { text: "Again." };
        setTimeout(writing.resolve, 50);
        return cutAfter(
          "June had",
          { reasoning: "Unfinished thought.", text: "June had", calls: [call("c1", log, {})] },
          signal,
        );
      });
      const first = await brokenTurn("How much in June?", async (id) => {
        await writing.promise;
        await cancel(id);
      });
      expect(first.status).toBe("cancelled");
      await turn("And in July?", { previous: first.id });
      const next = bodies[1]!;
      expectAccepted(next);
      const said = sentMessages(next).join();
      expect(said).toContain("June had");
      expect(said).not.toContain("Unfinished thought.");
      expect(newest(next)).toContain(CANCELLED);
    });

    it("dead with its process: nothing recorded after the call", async () => {
      serve(
        play({
          reasoning: "Both.",
          calls: ["c1", "c2"].map((id) => call(id, log, { message: `note ${id}`, level: "info" })),
        }),
      );
      const id = await turn("How much in June?");
      const rows = await runTranscriptRows(id);
      const answered = rows.find(({ entry }) => entry.kind === "message" && entry.role === "tool")!;
      await db
        .delete(transcriptEntries)
        .where(and(eq(transcriptEntries.runId, id), gt(transcriptEntries.id, answered.id)));
      await db
        .update(runs)
        .set({ status: "failed", error: "The platform stopped." })
        .where(eq(runs.id, id));
      const count = bodies.length;
      await turn("And in July?", { previous: id });
      const next = bodies[count]!;
      expectReused(bodies[0]!, next);
      expectAccepted(next);
      expect(next).toContain("note c1");
      expect(newest(next)).toContain("The previous run failed before it ended");
    });

    it("ended by an error of the model", async () => {
      serve(({ step }) => {
        if (step === 1) return { calls: [call("c1", log, { message: "June", level: "info" })] };
        if (step > 2) return { text: "Again." };
        return Response.json({ error: { message: "No such thing." } }, { status: 400 });
      });
      const first = await brokenTurn("How much in June?");
      expect(first.status).toBe("failed");
      await turn("And in July?", { previous: first.id });
      // The last request the model answered: the one it refused was never read.
      const [answered, next] = [bodies[0]!, bodies[2]!];
      expectReused(answered, next);
      expectAccepted(next);
      expect(next).toContain("Logged [info]: June");
      expect(next).not.toContain("No such thing.");
      expect(newest(next)).toContain("The previous run failed before it ended");
    });
  });

  it("states again what someone else changed since, once, and says what was deleted", async () => {
    const scope = { type: "user" as const, id: ctx.user.id };
    const set = (key: string, content: unknown) =>
      upsertPinned(agentId, ctx.defaultSpaceId, ctx.orgId, scope, key, content, null);
    await set("tone", "formal");
    await set("team", "Lyon");
    serve(
      play(
        { calls: [call("c1", pin, { key: "checkpoint", content: { month: "June" } })] },
        { text: "Kept." },
      ),
    );
    const first = await turn("How much in June?");
    expect(newest(bodies[0]!)).toContain("### tone\nformal");

    await set("checkpoint", { month: "August" });
    const [team] = (await listPinnedSlots(agentId, ctx.defaultSpaceId, scope)).filter(
      ({ key }) => key === "team",
    );
    await deletePinnedSlotById(PLATFORM_WRITER, team!.id, agentId, ctx.defaultSpaceId);
    const count = bodies.length;
    const second = await turn("And in July?", { previous: first });
    const told = newest(bodies[count]!);
    expect(told).toContain('"month": "August"');
    expect(told).toContain("### team\nDeleted since");
    expect(told).not.toContain("### tone");
    expect(told).not.toContain(PROMPT);

    await turn("And in August?", { previous: second });
    expect(newest(bodies.at(-1)!)).not.toMatch(/## Checkpoint|## Pinned Slots/);
  });

  it("reads the text of a turn on another model, not its reasoning", async () => {
    const other = await seedModel(otherModel);
    serve(
      play({
        reasoning: "Private thought.",
        text: "12 in June.",
        calls: [call("c1", log, { message: "June", level: "info" })],
      }),
    );
    const first = await turn("How much in June?", { model: other });
    const count = bodies.length;
    await turn("And in July?", { previous: first, model: other });
    await turn("And in July?", { previous: first });
    const [same, switched] = [bodies[count]!, bodies[count + 1]!];
    expect(same).toContain("Private thought.");
    expectAccepted(switched);
    expect(switched).toContain("12 in June.");
    for (const own of ["Private thought.", "sig_1", "enc_1", btoa("sig_1"), btoa("call_sig_1")]) {
      expect(switched).not.toContain(own);
    }
  });

  it("gives the prompt back beside the summary a later turn makes, once", async () => {
    await db
      .update(orgModels)
      .set({ contextWindow: 64_000, maxTokens: 4_096 })
      .where(eq(orgModels.id, modelId));
    // Three pages of a file: more than a summary keeps.
    const read = (body: string, id: string): WireAnswer => {
      const uri = /appstrate:\/\/run-input\/[\w.-]+/.exec(newest(body))![0];
      return {
        calls: [0, 1, 2].map((offset) => call(`${id}_${offset}`, "read_resource", { uri, offset })),
        promptTokens: 1_000,
      };
    };
    const file = "June: 12 invoices.\n".repeat(4_000);
    let answers = 0;
    serve(({ body }) => {
      // Only a request for a summary offers no tool.
      if (!(JSON.parse(body) as { tools?: unknown }).tools) {
        return { text: "Goal: count the invoices." };
      }
      switch ((answers += 1)) {
        case 1:
          return read(body, "c1");
        case 2:
          return { text: "12 in June.", promptTokens: 30_000 };
        case 3:
          return { ...read(body, "c2"), promptTokens: 61_000 };
        default:
          return { text: "Done.", promptTokens: 30_000 };
      }
    });
    const first = await turn("How much in June?", { attachment: await upload(file) });
    const second = await turn("And in July?", { previous: first, attachment: await upload(file) });
    const last = bodies.at(-1)!;
    expect(last).toContain("Goal: count the invoices.");
    expect(last.split(PROMPT)).toHaveLength(2);

    const count = bodies.length;
    await turn("And in August?", { previous: second });
    const next = bodies[count]!;
    expectReused(last, next);
    expectAccepted(next);
    expect(next.split(PROMPT)).toHaveLength(2);
    expect(newest(next)).toContain("follow the instructions given there again");
  });

  it("lets two runs continue the same turn at once, on one session", async () => {
    serve(play({ text: "12 in June." }));
    const first = await turn("How much in June?");
    const forks = await Promise.all(
      ["And in July?", "And in August?"].map((question) => launch(question, { previous: first })),
    );
    for (const id of forks) expect((await runEnded(id)).status).toBe("success");
    const [before, ...after] = bodies as [string, string, string];
    expect(after.map(newest).filter((text) => text.includes("July"))).toHaveLength(1);
    for (const next of after) expectReused(before, next);
    const session = (body: string) =>
      (JSON.parse(body) as { prompt_cache_key?: string }).prompt_cache_key;
    expect(new Set(bodies.map(session)).size).toBe(1);
  });

  it("logs, publishes a file and is asked for its output again, as a first run is", async () => {
    const agent = await seedAssistant("reporter", {
      output: {
        schema: {
          type: "object",
          properties: { invoices: { type: "number" } },
          required: ["invoices"],
        },
      },
    });
    // Each turn forgets its output first, and is asked for it.
    serve(({ step }) => {
      switch (step % 3) {
        case 1:
          return {
            calls: [
              call(`c${step}`, log, { message: `log ${step}`, level: "info" }),
              call(`p${step}`, "publish_file", { name: `${step}.md`, content: "# Report" }),
            ],
          };
        case 2:
          return { text: "It is done." };
        default:
          return { calls: [call(`o${step}`, "output", { data: { invoices: step } })] };
      }
    });
    const first = await turn("How much in June?", { agent });
    const [asked, last] = [bodies[1]!, bodies[2]!];
    const second = await turn("And in July?", { agent, previous: first });
    const next = bodies[3]!;
    // The request that asks for the output again offers fewer tools: only its messages compare.
    expectReused(asked, next);
    const sent = sentMessages(last);
    expect(sentMessages(next).slice(0, sent.length)).toEqual(sent);
    expectAccepted(next);

    const [row] = await db.select().from(runs).where(eq(runs.id, second));
    expect(row!.result).toMatchObject({ output: { invoices: 6 } });
    const steps = (await runTranscriptRows(second)).flatMap(({ entry }) =>
      entry.kind === "step" ? [entry.type] : [],
    );
    expect(steps).toEqual(expect.arrayContaining(["log", "file_published", "reprompt", "output"]));
  });

  it("sends the same bytes again when each turn brings and publishes files", async () => {
    serve(({ step }) =>
      step % 2 === 1
        ? {
            calls: [
              call(`p${step}`, "publish_file", { name: `${step}.md`, content: `Report ${step}` }),
            ],
          }
        : { text: "Published." },
    );
    let previous: string | undefined;
    for (const [at, listed] of [
      ["facts.txt"],
      ["facts.txt", "1.md"],
      ["facts.txt", "3.md", "1.md"],
    ].entries()) {
      const last = bodies.at(-1);
      previous = await turn(`Month ${at}?`, {
        ...(previous ? { previous } : {}),
        attachment: await upload(`Month ${at}: 12.`),
      });
      const next = bodies.at(-2)!;
      expect(
        [...newest(next).matchAll(/^- \*\*([\w.]+)\*\* .*→/gm)].map(([, name]) => name),
      ).toEqual(listed);
      if (last) expectReused(last, next);
      expectAccepted(next);
    }
  });

  it("fails, saying so, when the conversation is gone by the time its loop starts", async () => {
    const refused = async () => {
      const over = Promise.withResolvers<void>();
      const holding = Promise.withResolvers<void>();
      serve(async ({ step }) => {
        if (step === 2) {
          holding.resolve();
          await over.promise;
        }
        return { text: "Done." };
      });
      const first = await turn("How much in June?");
      await launch("Hold the only seat.");
      await holding.promise;
      const second = await launch("And in July?", { previous: first });
      await db.delete(transcriptEntries).where(eq(transcriptEntries.runId, first));
      over.resolve();
      const row = await runEnded(second);
      expect(row.status).toBe("failed");
      expect(row.error).toContain("The conversation this run continues can no longer be read");
      expect(bodies).toHaveLength(2);
    };
    await withEnv({ RUN_LOOP_MAX_CONCURRENCY: "1" }, refused, resetEnvCache);
  });
});
