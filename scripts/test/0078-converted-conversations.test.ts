// SPDX-License-Identifier: Apache-2.0

/**
 * The conversations migration `0078` converted, continued by the platform itself: a message is sent
 * in each over the API, or opened by the platform on a run they were owed, and the messages its
 * model is sent are the ones the former release sent for the same entries. Only the model provider
 * is scripted.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { asc, eq, getTableColumns, min } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { chatSessions, runs, transcriptEntries } from "@appstrate/db/schema";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { runConversationsToRuns } from "../migration/0078-chat-conversations-to-runs.ts";
import { defaultModel } from "../../apps/api/src/services/org-models.ts";
import { wakeConversation } from "../../apps/api/src/services/chat-messages/wake.ts";
import { createTestContext, type TestContext } from "../../apps/api/test/helpers/auth.ts";
import {
  chatOf,
  platformTextOf,
  scriptChat,
  textOf,
  type ModelRequest,
} from "../../apps/api/test/helpers/chat.ts";
import { truncateAll } from "../../apps/api/test/helpers/db.ts";
import { ensurePersonalSpaceFor } from "../../apps/api/test/helpers/personal-space.ts";
import { waitUntil } from "../../apps/api/test/helpers/run-connection-fixtures.ts";
import { seedScriptedModel } from "../../apps/api/test/helpers/scripted-model.ts";
import { seedPackage, seedRun } from "../../apps/api/test/helpers/seed.ts";

const AGENT = "@acme/triage";
const MODEL = "scripted";

type Turn = { id?: string; entries: TranscriptEntryBody[] };

const user = (...parts: Extract<TranscriptEntryBody, { role: "user" }>["parts"]) =>
  ({ kind: "message", role: "user", parts }) satisfies TranscriptEntryBody;
const said = (content: string) => user({ type: "text", content });
const answered = (content: string): TranscriptEntryBody => ({
  kind: "message",
  role: "assistant",
  parts: [{ type: "text", content }],
  finish_reason: "stop",
  model: MODEL,
});
const called = (id: string, name: string, args: Record<string, unknown>): TranscriptEntryBody => ({
  kind: "message",
  role: "assistant",
  parts: [{ type: "tool_call", id, name, arguments: args }],
  finish_reason: "tool_call",
  model: MODEL,
});
const returned = (id: string, text: string): TranscriptEntryBody => ({
  kind: "message",
  role: "tool",
  parts: [
    {
      type: "tool_call_response",
      id,
      response: { content: [{ type: "text", text }] },
      is_error: false,
    },
  ],
});
const step = (type: string, data: Record<string, unknown>): TranscriptEntryBody =>
  ({ kind: "step", type, level: "info", data }) as TranscriptEntryBody;

let ctx: TestContext;
let chat: ReturnType<typeof chatOf>;
let modelId: string;
let restore: () => void;

const ended = (finish_reason: string) =>
  step("turn_end", { finish_reason, model_id: modelId, model_label: MODEL });

/** A conversation as `origin/main` stored it: its turns name no run, its row no last message. */
async function former(
  turns: (ids: number[]) => Turn[],
  over: Partial<typeof chatSessions.$inferInsert> = {},
): Promise<string> {
  const id = chat.newId();
  await db.insert(chatSessions).values({
    id,
    orgId: ctx.orgId,
    userId: ctx.user.id,
    spaceId: ctx.defaultSpaceId,
    title: "Factures",
    turnChoices: { modelId, locale: "fr" },
    ...over,
  });
  const stored: number[] = [];
  for (let at = 0; at < turns(stored).length; at += 1) {
    // Built again for each turn: a later one names the entries of those before it.
    const turn = turns(stored)[at]!;
    const rows = await db
      .insert(transcriptEntries)
      .values(
        turn.entries.map((entry) => ({
          orgId: ctx.orgId,
          chatSessionId: id,
          turnId: turn.id ?? `trn_${Bun.hash(`${id} ${at}`).toString(16).padStart(32, "0")}`,
          kind: entry.kind,
          entry,
        })),
      )
      .returning({ id: transcriptEntries.id });
    stored.push(...rows.map((row) => row.id));
  }
  return id;
}

/** In the order of their entries: two of them can start within one millisecond. */
const messagesOf = (id: string) =>
  db
    .select(getTableColumns(runs))
    .from(runs)
    .innerJoin(transcriptEntries, eq(transcriptEntries.runId, runs.id))
    .where(eq(runs.messageSessionId, id))
    .groupBy(runs.id)
    .orderBy(asc(min(transcriptEntries.id)));
const runOf = async (id: string) => (await db.select().from(runs).where(eq(runs.id, id)))[0]!;

const convert = () => runConversationsToRuns({ apply: true, out: () => {} });

/** What a request holds of the conversation, its instructions aside, in the provider's own shape. */
const sentTo = (request: ModelRequest | undefined) =>
  (request?.messages ?? [])
    .filter(({ role }) => role !== "system")
    .map((message) => {
      const { role, tool_calls: calls } = message;
      return {
        role,
        text: textOf(message),
        ...(calls && {
          calls: (calls as { id: string; function: { name: string; arguments: string } }[]).map(
            (call) => [call.id, call.function.name, JSON.parse(call.function.arguments)],
          ),
        }),
      };
    });

/** The history `id`'s next message starts from, then its own words after the platform's. */
async function nextMessage(id: string, text: string) {
  const { requests, restore: stop } = scriptChat(() => "Entendu.");
  restore = stop;
  const run = await chat.say(id, text);
  expect(run).toMatchObject({ status: "success", messageSessionId: id, ofAssistant: true });
  expect(requests).toHaveLength(1);
  const sent = sentTo(requests[0]);
  const own = sent.pop()!;
  expect(own.role).toBe("user");
  // A converted message holds nothing the platform told: the first one after it tells it all.
  expect(platformTextOf(requests[0]!)).toContain("Current date and time");
  expect(own.text.split("</appstrate_context>")[1]!.trim()).toBe(text);
  stop();
  return { history: sent, run };
}

beforeEach(async () => {
  restore = () => {};
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "acme" });
  await ensurePersonalSpaceFor(ctx.orgId, ctx.user.id);
  await seedPackage({ id: AGENT, orgId: ctx.orgId, homeSpaceId: ctx.defaultSpaceId });
  chat = chatOf(ctx);
  modelId = await seedScriptedModel(ctx.orgId, MODEL);
  await defaultModel.setDefault(ctx.orgId, modelId);
});
afterEach(() => restore());

describe("a message sent in a converted conversation starts from what it held", () => {
  it("calls, an old result, a file, mentions, a launch, a stopped turn", async () => {
    const id = await former(() => [
      {
        entries: [
          said("Combien de factures en mai ?"),
          called("c1", "run_and_wait", { scope: "@acme", name: "triage" }),
          returned("c1", '{"status":"success"}'),
          answered("Il y en a 42."),
          ended("stop"),
        ],
      },
      {
        entries: [
          user(
            { type: "text", content: "Compare avec :agent[Triage]{name=run-triage} et ceci" },
            {
              type: "file",
              uri: "appfile://file_old",
              mime_type: "text/csv",
              name: "mai.csv",
              size: 2048,
            },
          ),
          called("c2", "search", { query: "factures" }),
          ended("cancelled"),
        ],
      },
      {
        entries: [
          user(
            { type: "text", content: ":agent[Triage]{name=run-triage}" },
            {
              type: "agent_launch",
              name: "run-triage",
              title: "Triage",
              instructions: "Launch @acme/triage.",
            },
          ),
          called("c3", "invoke_operation", { operationId: "getRun" }),
          // As `0074` left the result of a call older than the transcripts: no MCP content.
          {
            kind: "message",
            role: "tool",
            parts: [
              {
                type: "tool_call_response",
                id: "c3",
                response: { status: 200, body: { id: "run_1" } },
                is_error: false,
              },
            ],
          },
          answered("Fait."),
          ended("length"),
        ],
      },
    ]);
    await convert();
    expect((await nextMessage(id, "Et en juin ?")).history).toEqual([
      { role: "user", text: "Combien de factures en mai ?" },
      {
        role: "assistant",
        text: "",
        calls: [["c1", "run_and_wait", { scope: "@acme", name: "triage" }]],
      },
      { role: "tool", text: '{"status":"success"}' },
      { role: "assistant", text: "Il y en a 42." },
      {
        role: "user",
        text:
          "Compare avec /Triage et ceci\n\n" +
          "[Attached file: mai.csv — appfile://file_old — text/csv, 2.0 KB]",
      },
      { role: "assistant", text: "", calls: [["c2", "search", { query: "factures" }]] },
      { role: "tool", text: "No result provided" },
      { role: "user", text: "Launch @acme/triage." },
      {
        role: "assistant",
        text: "",
        calls: [["c3", "invoke_operation", { operationId: "getRun" }]],
      },
      { role: "tool", text: '{"status":200,"body":{"id":"run_1"}}' },
      { role: "assistant", text: "Fait." },
    ]);
  });

  it("the notices of its runs, in the two shapes they were stored in", async () => {
    const id = await former(() => [
      { entries: [said("Lance les trois."), answered("Lancés."), ended("stop")] },
      {
        id: "run_notice_run_a",
        entries: [
          answered("Run `run_a` finished (success)."),
          step("turn_end", { finish_reason: "stop" }),
        ],
      },
      {
        id: "run_notice_run_b",
        entries: [
          step("turn_end", {
            finish_reason: "stop",
            run_notice: {
              runId: "run_b",
              spaceId: ctx.defaultSpaceId,
              packageId: AGENT,
              status: "failed",
              files: [{ id: "file_1", name: "a.csv", size: 3 }],
            },
          }),
        ],
      },
      {
        entries: [
          step("reprompt", { reason: "runs_ended", text: "A run you launched ended.", runs: [] }),
          answered("Vu."),
          ended("stop"),
        ],
      },
    ]);
    await convert();
    expect((await nextMessage(id, "Et maintenant ?")).history).toEqual([
      { role: "user", text: "Lance les trois." },
      { role: "assistant", text: "Lancés." },
      { role: "assistant", text: "Run `run_a` finished (success)." },
      {
        role: "assistant",
        text:
          "Run `run_b` finished (failed) after the turn that launched it ended. Files it published:" +
          "\n\n- `a.csv` (3 bytes) — `appfile://file_1`",
      },
      { role: "user", text: "A run you launched ended." },
      { role: "assistant", text: "Vu." },
    ]);
  });

  it("its summary, the skill loaded before it, and what it kept", async () => {
    const uri = "skill://spc_1/acme/tri@draft/tri/SKILL.md";
    const skill = "---\nname: tri\ndescription: Trier\n---\nTrie.";
    const id = await former((ids) => [
      {
        entries: [
          said("Ma question d'hier"),
          called("s1", "read_resource", { uri }),
          returned("s1", skill),
          answered("Ma réponse d'hier"),
          ended("stop"),
        ],
      },
      { entries: [said("La suite"), answered("Suivie."), ended("stop")] },
      {
        entries: [
          said("Encore"),
          step("compaction", {
            summary: "Hier, une question a eu sa réponse.",
            kept_from_entry_id: String(ids[5]),
            tokens_before: 900,
            tokens_after: 90,
          }),
          answered("Voilà."),
          ended("stop"),
        ],
      },
    ]);
    await convert();
    const [summary, given, ...kept] = (await nextMessage(id, "Et demain ?")).history;
    expect(summary!.text).toContain("<summary>\nHier, une question a eu sa réponse.\n</summary>");
    expect(given!.text).toContain(
      `<skill id="@acme/tri" uri="${uri}" definition="draft">\n${skill}\n</skill>`,
    );
    expect(kept).toEqual([
      { role: "user", text: "La suite" },
      { role: "assistant", text: "Suivie." },
      { role: "user", text: "Encore" },
      { role: "assistant", text: "Voilà." },
    ]);
  });

  it("and is one more message of it, on the model it ran on", async () => {
    const other = await seedScriptedModel(ctx.orgId, "other");
    const id = await former(() => [{ entries: [said("Un"), answered("Une"), ended("stop")] }], {
      turnChoices: { modelId: other, locale: "en" },
      pinnedSkills: ["@acme/tri"],
      skillStatus: { "@acme/tri": { status: "injected", chars: 12 } },
    });
    await convert();
    expect(await chat.session(id)).toMatchObject({
      generating: false,
      model_id: other,
      pins: [{ id: "@acme/tri", status: "injected", chars: 12 }],
    });
    const [converted] = await messagesOf(id);
    const { run } = await nextMessage(id, "Deux");
    expect(run).toMatchObject({
      previousRunId: converted!.id,
      conversationId: converted!.id,
      packageId: converted!.packageId,
      spaceId: converted!.spaceId,
      modelLabel: "other",
    });
    expect((await chat.transcript(id)).map((entry) => entry.turn_id)).toEqual([
      ...Array(3).fill(converted!.id),
      ...Array(3).fill(run.id),
    ]);
  });
});

describe("a converted conversation is told the runs it was owed", () => {
  it("in a message of the platform's, with the choices and the role preview it had", async () => {
    const viewAs = `org_role=member; space=${ctx.defaultSpaceId}; role=preset:operator`;
    const id = await former(
      () => [
        {
          entries: [
            said("Lance le tri"),
            called("c1", "start_run", { scope: "@acme", name: "triage", wait: 0 }),
            returned("c1", '{"status":"pending"}'),
            answered("C'est lancé."),
            ended("stop"),
          ],
        },
        // The last turn was the platform's: the choices are the conversation's all the same.
        {
          entries: [
            step("reprompt", { reason: "runs_ended", text: "A run you launched ended.", runs: [] }),
            answered("Un autre a fini."),
            ended("stop"),
          ],
        },
      ],
      { turnChoices: { modelId, locale: "en", contextAllSpaces: true, viewAs } },
    );
    const owed = await seedRun({
      packageId: AGENT,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      status: "success",
      completedAt: new Date(),
      result: { output: "42 factures" },
      originChatSessionId: id,
      originToolCallId: "c1",
      chatEndOwed: true,
    });
    await convert();
    const [launching, last] = await messagesOf(id);
    expect((await runOf(owed.id)).originRunId).toBe(launching!.id);

    const { requests, restore: stop } = scriptChat(() => "42 factures sont triées.");
    restore = stop;
    expect(await wakeConversation({ orgId: ctx.orgId, sessionId: id })).toBeUndefined();
    const woken = await chat.ended(id);
    expect(woken).toMatchObject({
      status: "success",
      previousRunId: last!.id,
      messageChoices: { locale: "en", contextAllSpaces: true },
      platformCeiling: { chatSessionId: id, viewAs },
    });
    expect(requests).toHaveLength(1);
    const sent = sentTo(requests[0]);
    expect(sent.slice(0, -1)).toEqual([
      { role: "user", text: "Lance le tri" },
      {
        role: "assistant",
        text: "",
        calls: [["c1", "start_run", { scope: "@acme", name: "triage", wait: 0 }]],
      },
      { role: "tool", text: '{"status":"pending"}' },
      { role: "assistant", text: "C'est lancé." },
      { role: "user", text: "A run you launched ended." },
      { role: "assistant", text: "Un autre a fini." },
    ]);
    const prompt = sent.at(-1)!;
    expect(prompt.role).toBe("user");
    expect(prompt.text).toContain(`{"id":"${owed.id}"`);
    expect(prompt.text).toContain("42 factures");
    await waitUntil("the end told", async () => !(await runOf(owed.id)).chatEndOwed);
  });
});
