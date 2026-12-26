// SPDX-License-Identifier: Apache-2.0

/**
 * Going back in a conversation: a message edited, tried again or answered otherwise goes on from the
 * message before it, on a path of its own. What each path reads, shows and is told; the head, which
 * chooses it. The platform is the real one; only the model provider is scripted.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { and, eq } from "drizzle-orm";
import {
  assistantProposals,
  chatSessions,
  files,
  runs,
  transcriptEntries,
} from "@appstrate/db/schema";
import type { ChatPath } from "@appstrate/core/chat-contract";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import {
  lastAgentRuns,
  livingRuns,
  owedRuns,
} from "../../../src/services/chat-messages/owed-runs.ts";
import {
  MAX_OPENED_IN_A_ROW,
  sweepOwedConversations,
  wakeConversation,
} from "../../../src/services/chat-messages/wake.ts";
import { showVersion } from "../../../src/services/chat-messages/show-version.ts";
import { createProposal } from "../../../src/services/assistant/proposals.ts";
import { defaultModel } from "../../../src/services/org-models.ts";
import { appendTranscriptEntries } from "../../../src/services/state/transcript.ts";
import { getTestApp } from "../../helpers/app.ts";
import { assistantOf, writeSkill } from "../../helpers/assistant.ts";
import {
  createTestContext,
  memberContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  chatOf,
  expectExtends,
  lastUserText,
  messageOf,
  platformTextOf,
  scriptChat,
  textOf,
  type ModelRequest,
} from "../../helpers/chat.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { seedConversation, seedMessage } from "../../helpers/message-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { hang, runEnded, seedScriptedModel } from "../../helpers/scripted-model.ts";
import { seedRun, seedUpload } from "../../helpers/seed.ts";

const wordsOf = (message: ModelRequest["messages"][number]) =>
  textOf(message).replace(/^[\s\S]*<\/appstrate_context>\s*/, "");

/** What a request holds of the conversation: who said what, in order. */
const threadOf = (request: ModelRequest) =>
  request.messages.slice(1).map((message) => `${message.role}: ${wordsOf(message)}`);

const noticesIn = (entries: readonly PublicTranscriptEntry[]) =>
  entries.flatMap((entry) =>
    entry.kind === "step" && entry.data.run_notice
      ? [(entry.data.run_notice as { runId: string }).runId]
      : [],
  );

describe("a conversation that goes back", () => {
  let ctx: TestContext;
  let chat: ReturnType<typeof chatOf>;
  let id: string;
  let modelId: string;
  let requests: ModelRequest[];
  let restore: () => void;
  let uninstall: () => void;

  function script(...args: Parameters<typeof scriptChat>) {
    restore();
    const scripted = scriptChat(...args);
    ({ restore, requests } = scripted);
    return scripted;
  }
  /** Answers each message with its own words. */
  const echo = () => script((request) => `re ${wordsOf(request.messages.at(-1)!)}`);

  beforeEach(async () => {
    restore = () => {};
    await truncateAll();
    uninstall = await installRuntimeBoundSystemPackages();
    ctx = await createTestContext();
    chat = chatOf(ctx);
    modelId = await seedScriptedModel(ctx.orgId);
    await defaultModel.setDefault(ctx.orgId, modelId);
    await assistantOf(ctx);
    id = chat.newId();
    echo();
  });
  afterEach(() => {
    restore();
    uninstall();
  });

  const headOf = async () => (await chat.row(id))!.headRunId!;
  const conversation = () => ({ orgId: ctx.orgId, sessionId: id });
  const said = async (text: string) => (await chat.say(id, text)).id;
  /** Sends `text` in place of `turnId`, from the head. */
  const edit = async (turnId: string, text: string) =>
    (
      await chat.open(id, {
        message: messageOf(text),
        replaces_turn_id: turnId,
        head_turn_id: await headOf(),
      })
    ).id;
  const show = async (turnId: string, headTurnId?: string) =>
    chat.request(`/sessions/${id}/head`, "PUT", {
      turn_id: turnId,
      head_turn_id: headTurnId ?? (await headOf()),
    });
  const shown = async (turnId: string): Promise<ChatPath> => {
    const response = await show(turnId);
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()) as ChatPath;
  };
  const pathOf = async (): Promise<ChatPath> => {
    const { head_turn_id, versions } = (await chat.session(id)) as unknown as ChatPath;
    return { head_turn_id, versions };
  };
  /** The words of the thread on screen. */
  const thread = async () =>
    (await chat.transcript(id)).flatMap((entry) =>
      entry.kind === "message"
        ? entry.parts.flatMap((part) => ("content" in part ? [String(part.content)] : []))
        : [],
    );
  const refusal = async (response: Response) => {
    const { code, param } = (await response.json()) as { code: string; param?: string };
    return { status: response.status, code, ...(param ? { param } : {}) };
  };
  /** A run launched by the message `originRunId`. */
  const launchedBy = async (
    originRunId: string,
    over: Partial<Parameters<typeof seedRun>[0]> = {},
  ) =>
    (
      await seedRun({
        packageId: null,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        status: "success",
        completedAt: new Date(Date.now() - 1_000),
        result: { output: "42 factures" },
        originChatSessionId: id,
        originRunId,
        chatEndOwed: true,
        ...over,
      })
    ).id;

  describe("sends the model the current path alone, on the bytes already sent", () => {
    it("after an edit of the last, a middle and the first message", async () => {
      const [a, b, c] = [await said("un"), await said("deux"), await said("trois")];
      const [first, second] = requests;
      const title = (await chat.row(id))!.title;

      const c2 = await edit(c, "trois bis");
      expect(threadOf(requests.at(-1)!)).toEqual([
        "user: un",
        "assistant: re un",
        "user: deux",
        "assistant: re deux",
        "user: trois bis",
      ]);
      expectExtends(requests.at(-1)!, second!);

      const b2 = await edit(b, "deux bis");
      expect(threadOf(requests.at(-1)!)).toEqual([
        "user: un",
        "assistant: re un",
        "user: deux bis",
      ]);
      expectExtends(requests.at(-1)!, first!);

      const a2 = await edit(a, "un bis");
      const alone = requests.at(-1)!;
      expect(threadOf(alone)).toEqual(["user: un bis"]);
      // The first message of a path is told all that the first of the conversation was.
      expect(alone.messages[0]).toEqual(first!.messages[0]!);
      expect(platformTextOf(alone)).toContain("## Spaces you can act in");

      await said("suite");
      expect(threadOf(requests.at(-1)!)).toEqual([
        "user: un bis",
        "assistant: re un bis",
        "user: suite",
      ]);
      expectExtends(requests.at(-1)!, alone);

      const rows = await db.select().from(runs).where(eq(runs.messageSessionId, id));
      expect(rows).toHaveLength(7);
      const previous = new Map(rows.map((row) => [row.id, row.previousRunId]));
      expect([a, a2, b, b2, c, c2].map((turn) => previous.get(turn))).toEqual([
        null,
        null,
        a,
        a,
        b,
        b,
      ]);
      // One conversation, with the title of its first words.
      expect((await chat.row(id))!.title).toBe(title);
    });

    it("its files and the skills it was given included", async () => {
      const { scope } = await assistantOf(ctx);
      const tone = await writeSkill(ctx, "tone", "Rhyme.");
      const cite = `Utilise :skill[tone]{name=${tone}} ici`;
      const uri = await seedUpload(
        { ...ctx, defaultSpaceId: scope.spaceId },
        { name: "notes.txt", text: "Kiwi" },
      );
      await said("un");
      const b = await chat.open(id, {
        message: {
          ...messageOf(cite),
          parts: [
            { type: "text", text: cite },
            { type: "file", url: uri, mediaType: "text/plain", filename: "notes.txt" },
          ],
        },
      });
      expect(platformTextOf(requests.at(-1)!)).toContain("Rhyme.");
      await edit(b.id, "sans rien");
      expect(JSON.stringify(requests.at(-1)!.messages)).not.toContain("notes.txt");
      expect(JSON.stringify(requests.at(-1)!.messages)).not.toContain("Rhyme.");
      // Given on the other path only: given again here.
      await said(cite);
      expect(platformTextOf(requests.at(-1)!)).toContain("Rhyme.");
      // The files are the conversation's.
      const kept = await db.select().from(files).where(eq(files.chatSessionId, id));
      expect(kept).toHaveLength(1);
    });

    it("its summary included: above one, the entries it stands for are read again", async () => {
      await said("un");
      const b = await said("deux");
      const c = await said("trois");
      const [kept] = (await chat.transcript(id)).filter((entry) => entry.turn_id === c);
      await appendTranscriptEntries({ orgId: ctx.orgId }, { runId: c }, [
        {
          kind: "step",
          type: "compaction",
          level: "info",
          data: { summary: "RÉSUMÉ DU DÉBUT", kept_from_entry_id: kept!.id },
        },
      ]);
      const d = await said("quatre");
      const withSummary = threadOf(requests.at(-1)!).join("\n");
      expect(withSummary).toContain("RÉSUMÉ DU DÉBUT");
      expect(withSummary).not.toContain("user: un\n");

      await edit(b, "deux bis");
      expect(threadOf(requests.at(-1)!)).toEqual([
        "user: un",
        "assistant: re un",
        "user: deux bis",
      ]);
      await shown(d);
      await edit(d, "quatre bis");
      const back = threadOf(requests.at(-1)!).join("\n");
      expect(back).toContain("RÉSUMÉ DU DÉBUT");
      expect(back).not.toContain("deux bis");
    });
  });

  describe("may say the same again", () => {
    it("with the message's own words and files, stored once more", async () => {
      const { scope } = await assistantOf(ctx);
      const uri = await seedUpload(
        { ...ctx, defaultSpaceId: scope.spaceId },
        { name: "notes.txt", text: "Kiwi" },
      );
      await said("un");
      const b = await chat.open(id, {
        message: {
          ...messageOf("lis"),
          parts: [
            { type: "text", text: "lis" },
            { type: "file", url: uri, mediaType: "text/plain", filename: "notes.txt" },
          ],
        },
      });
      const first = threadOf(requests.at(-1)!);
      const again = await chat.open(id, { replaces_turn_id: b.id, head_turn_id: b.id });
      expect(threadOf(requests.at(-1)!)).toEqual(first);
      expect(first.at(-1)).toContain("notes.txt");
      // The time it tells is its own.
      expect(lastUserText(requests.at(-1)!).match(/<appstrate_context>/g)).toHaveLength(1);
      const opening = (await chat.transcript(id)).find((entry) => entry.turn_id === again.id);
      expect(opening).toMatchObject({
        role: "user",
        parts: [{ content: "lis" }, { type: "file", name: "notes.txt" }],
      });
      expect(await db.select().from(files).where(eq(files.chatSessionId, id))).toHaveLength(1);
      expect(await pathOf()).toEqual({
        head_turn_id: again.id,
        versions: [{ turn_id: again.id, turn_ids: [b.id, again.id] }],
      });
    });

    it("after a failure of the first message", async () => {
      script(() => Response.json({ error: { message: "model down" } }, { status: 400 }));
      const failed = await chat.say(id, "un");
      expect(failed.status).toBe("failed");
      echo();
      const again = await chat.open(id, { replaces_turn_id: failed.id, head_turn_id: failed.id });
      expect(again).toMatchObject({ status: "success", previousRunId: null });
      expect(threadOf(requests[0]!)).toEqual(["user: un"]);
      expect(await thread()).toEqual(["un", "re un"]);
    });

    it("or answer a question otherwise: on its card, again the same, or in a message", async () => {
      script((request) =>
        wordsOf(request.messages.at(-1)!) === "facture"
          ? {
              name: "ask_user",
              arguments: {
                questions: [
                  { question: "Quel pays ?", choices: [{ label: "France" }, { label: "Canada" }] },
                ],
              },
            }
          : "Bien.",
      );
      const q = await said("facture");
      const call = (await chat.transcript(id)).flatMap((entry) =>
        entry.kind === "message" && entry.role === "assistant"
          ? entry.parts.filter((part) => part.type === "tool_call")
          : [],
      )[0]!;
      const answer = (label: string) => ({
        turn_id: q,
        call_id: call.id,
        answers: [{ choices: [label] }],
      });
      const result = () =>
        textOf(requests.at(-1)!.messages.findLast(({ role }) => role === "tool"));
      const a = (await chat.open(id, { answer: answer("France") })).id;
      expect(result()).toContain("Chosen: France");
      await said("ensuite");

      const replaced = async (turnId: string, body: Record<string, unknown>) =>
        (
          await chat.open(id, {
            ...body,
            replaces_turn_id: turnId,
            head_turn_id: await headOf(),
          })
        ).id;
      const a2 = await replaced(a, { answer: answer("Canada") });
      expect(result()).toContain("Chosen: Canada");
      expect(JSON.stringify(requests.at(-1)!.messages)).not.toContain("ensuite");
      const a3 = await replaced(a2, {});
      expect(result()).toContain("Chosen: Canada");
      const a4 = await replaced(a3, { message: messageOf("la Suisse") });
      expect(result()).toContain("a message of their own");
      expect(await pathOf()).toEqual({
        head_turn_id: a4,
        versions: [{ turn_id: a4, turn_ids: [a, a2, a3, a4] }],
      });

      // The question edited away is no longer anybody's to answer.
      await edit(q, "laisse");
      const late = await chat.post(id, { answer: answer("France") });
      expect(await refusal(late)).toEqual({ status: 409, code: "chat_head_moved" });
      // Open again once one goes back to a path that ends on it.
      const other = await said("facture");
      await edit(other, "autre chose");
      await shown(other);
      const [openCall] = (await chat.transcript(id)).flatMap((entry) =>
        entry.turn_id === other && entry.kind === "message" && entry.role === "assistant"
          ? entry.parts.filter((part) => part.type === "tool_call")
          : [],
      );
      const run = await chat.open(id, {
        answer: { turn_id: other, call_id: openCall!.id, skipped: true },
      });
      expect(run).toMatchObject({ status: "success", previousRunId: other });
    });
  });

  describe("refuses", () => {
    it("another version from a head that is no longer the last, or while a message runs", async () => {
      const [a, left] = [await said("un"), await said("deux")];
      const b = await edit(left, "deux ter");
      const from = (head: string, turnId = b) =>
        chat.post(id, {
          message: messageOf("bis"),
          replaces_turn_id: turnId,
          head_turn_id: head,
        });
      expect(await refusal(await from(a))).toEqual({ status: 409, code: "chat_head_moved" });
      const missing = await chat.post(id, { message: messageOf("bis"), replaces_turn_id: b });
      expect(missing.status).toBe(400);

      const entered = Promise.withResolvers<void>();
      script(async (_request, signal) => {
        entered.resolve();
        return hang(signal);
      });
      const c = await chat.accepted(id, "trois");
      await entered.promise;
      expect(await refusal(await from(c))).toEqual({ status: 409, code: "chat_turn_in_flight" });
      expect(await refusal(await show(left, c))).toEqual({
        status: 409,
        code: "chat_turn_in_flight",
      });
      // Already on screen: nothing to change, but on a screen that is late.
      expect((await show(a, c)).status).toBe(200);
      expect(await refusal(await show(a, b))).toEqual({ status: 409, code: "chat_head_moved" });
      await chat.request(`/sessions/${id}/stop`, "POST");
      await runEnded(c);
      expect(await db.select().from(runs).where(eq(runs.messageSessionId, id))).toHaveLength(4);
    });

    it("another version of what the person did not open here", async () => {
      const a = await said("un");
      await launchedBy(a);
      await wakeConversation(conversation());
      const woken = await runEnded(await headOf());
      expect(woken.id).not.toBe(a);
      const b = await said("deux");
      const b2 = await edit(b, "deux bis");
      const elsewhere = await seedMessage(ctx, null, await seedConversation(ctx));
      for (const turnId of [woken.id, b, elsewhere.id, "run_unknown"]) {
        const response = await chat.post(id, {
          message: messageOf("bis"),
          replaces_turn_id: turnId,
          head_turn_id: b2,
        });
        expect({ turnId, ...(await refusal(response)) }).toEqual({
          turnId,
          status: 400,
          code: "invalid_request",
          param: "replaces_turn_id",
        });
      }
    });

    it("a message written on another path, not one the platform went on from", async () => {
      const a = await said("un");
      const b = await said("deux");
      const b2 = await edit(b, "deux bis");
      const onto = (head: string) => chat.send(id, "suite", { head_turn_id: head });
      expect(await refusal(await onto(b))).toEqual({ status: 409, code: "chat_head_moved" });
      expect((await onto(a)).status).toBe(202);
      const next = await runEnded(await headOf());
      expect(next.previousRunId).toBe(b2);
    });

    it("anybody but its author, and a message of no version", async () => {
      const a = await said("un");
      const a2 = await edit(a, "un bis");
      const other = chatOf(await memberContext(ctx, "admin", "admin"));
      const body = { turn_id: a, head_turn_id: a2 };
      expect((await other.request(`/sessions/${id}/head`, "PUT", body)).status).toBe(404);
      expect((await show("run_unknown")).status).toBe(404);
      const extra = await chat.request(`/sessions/${id}/head`, "PUT", { ...body, more: 1 });
      expect(extra.status).toBe(400);
      expect(await headOf()).toBe(a2);
    });
  });

  describe("chooses its path by its head", () => {
    it("and shows, reads and answers the versions of that one alone", async () => {
      const [a, b, c] = [await said("un"), await said("deux"), await said("trois")];
      expect(await pathOf()).toEqual({ head_turn_id: c, versions: [] });
      const b2 = await edit(b, "deux bis");
      const c2 = await said("trois bis");
      const c3 = await edit(c2, "trois ter");
      expect(await pathOf()).toEqual({
        head_turn_id: c3,
        versions: [
          { turn_id: b2, turn_ids: [b, b2] },
          { turn_id: c3, turn_ids: [c2, c3] },
        ],
      });
      expect(await thread()).toEqual([
        "un",
        "re un",
        "deux bis",
        "re deux bis",
        "trois ter",
        "re trois ter",
      ]);
      expect(await chat.session(id)).toMatchObject({ generating: false });

      expect(await shown(b)).toEqual({
        head_turn_id: c,
        versions: [{ turn_id: b, turn_ids: [b, b2] }],
      });
      expect(await pathOf()).toEqual(await shown(a));
      expect(await thread()).toEqual(["un", "re un", "deux", "re deux", "trois", "re trois"]);
      // Of the paths under a version, the last one written.
      expect(await shown(b2)).toMatchObject({ head_turn_id: c3 });
      await shown(c2);
      await said("suite");
      expect(threadOf(requests.at(-1)!)).toEqual([
        "user: un",
        "assistant: re un",
        "user: deux bis",
        "assistant: re deux bis",
        "user: trois bis",
        "assistant: re trois bis",
        "user: suite",
      ]);
    });

    it("the first message's versions included", async () => {
      const a = await said("un");
      const a2 = await edit(a, "un bis");
      const versions = (turnId: string) => ({
        head_turn_id: turnId,
        versions: [{ turn_id: turnId, turn_ids: [a, a2] }],
      });
      expect(await pathOf()).toEqual(versions(a2));
      expect(await shown(a)).toEqual(versions(a));
    });

    it("which stays where a message moved it since a choice was read", async () => {
      const a = await said("un");
      const a2 = await edit(a, "un bis");
      const transaction = db.transaction.bind(db);
      const held = spyOn(db, "transaction").mockImplementationOnce((async (
        ...args: Parameters<typeof transaction>
      ) => {
        held.mockRestore();
        await said("deux");
        return transaction(...args);
      }) as typeof db.transaction);
      const choice = showVersion(conversation(), { turnId: a, headTurnId: a2 });
      expect(await choice.catch((error: unknown) => error)).toMatchObject({
        code: "chat_head_moved",
      });
      expect(await thread()).toEqual(["un bis", "re un bis", "deux", "re deux"]);
    });

    it("moved by one of the choices, edits and messages sent at once", async () => {
      const a = await said("un");
      const b = await said("deux");
      const b2 = await edit(b, "deux bis");
      const gate = Promise.withResolvers<void>();
      script(async (_request, signal) => {
        await Promise.race([gate.promise, hang(signal)]);
        return "Bien.";
      });
      const version = (turnId: string, text: string) =>
        chat.post(id, {
          message: messageOf(text),
          replaces_turn_id: turnId,
          head_turn_id: b2,
        });
      const responses = await Promise.all([
        version(b2, "x"),
        version(b2, "y"),
        version(a, "z"),
        version(a, "t"),
        show(b, b2),
        chat.send(id, "suite", { head_turn_id: b2 }),
      ]);
      const stored = await db.select().from(runs).where(eq(runs.messageSessionId, id));
      const sent = responses.filter(({ status }) => status === 202);
      expect(sent).toHaveLength(responses[4]!.status === 200 ? 0 : 1);
      expect(stored).toHaveLength(3 + sent.length);
      for (const response of responses) {
        if (response.status === 202 || response.status === 200) continue;
        expect(response.status).toBe(409);
        expect(["chat_head_moved", "chat_turn_in_flight"]).toContain(
          ((await response.json()) as { code: string }).code,
        );
      }
      gate.resolve();
      await runEnded(await headOf());
    });

    it("whose entries alone a page serves: one after another path's entry is refused", async () => {
      await said("un");
      const b = await said("deux");
      const before = await chat.transcript(id);
      const last = before.at(-1)!.id;
      const page = (after: string) => chat.request(`/sessions/${id}/transcript?after=${after}`);
      expect(((await (await page(last)).json()) as { data: unknown[] }).data).toEqual([]);
      const b2 = await edit(b, "deux bis");
      expect(await refusal(await page(last))).toEqual({ status: 409, code: "chat_head_moved" });
      const common = before.findLast((entry) => entry.turn_id !== b)!.id;
      const rest = (await (await page(common)).json()) as { data: PublicTranscriptEntry[] };
      expect(new Set(rest.data.map((entry) => entry.turn_id))).toEqual(new Set([b2]));
      expect((await page("999999999")).status).toBe(409);
    });
  });

  describe("tells each path of the runs it launched", () => {
    it("their end kept on a path left behind, shown when one comes back, resuming nothing", async () => {
      await said("un");
      const b = await said("deux");
      const run = await launchedBy(b);
      const b2 = await edit(b, "deux bis");
      const sent = requests.length;
      await wakeConversation(conversation());
      await sweepOwedConversations(new Date());
      expect(await headOf()).toBe(b2);
      expect(requests).toHaveLength(sent);
      expect(await owedRuns(conversation())).toEqual([]);
      expect(JSON.stringify(requests.at(-1)!.messages)).not.toContain(run);

      await shown(b);
      expect(noticesIn(await chat.transcript(id))).toEqual([run]);
      expect(requests).toHaveLength(sent);
      await wakeConversation(conversation());
      expect(await headOf()).toBe(b);
      await said("alors ?");
      expect(threadOf(requests.at(-1)!).join("\n")).toContain(run);
      // The notice is that path's: the other one still shows none.
      await shown(b2);
      expect(noticesIn(await chat.transcript(id))).toEqual([]);
      await said("et là ?");
      expect(JSON.stringify(requests.at(-1)!.messages)).not.toContain(run);
    });

    it("with the message that goes on from where they were launched, told elsewhere or not", async () => {
      const a = await said("un");
      const run = await launchedBy(a);
      await wakeConversation(conversation());
      const woken = await runEnded(await headOf());
      expect(woken.previousRunId).toBe(a);
      const b = await said("deux");
      // On a path that goes on from `a`, nobody told it.
      const twin = await seedMessage(ctx, null, id, { previousRunId: a });
      await db.update(chatSessions).set({ headRunId: twin.id }).where(eq(chatSessions.id, id));
      await edit(twin.id, "autrement");
      const told = platformTextOf(requests.at(-1)!);
      expect(told).toContain("A run you launched ended.");
      expect(told).toContain(run);
      expect(told).toContain("42 factures");
      await said("suite");
      expect(platformTextOf(requests.at(-1)!)).not.toContain(run);
      // On the path that was told, an edit does not tell it twice.
      await shown(b);
      await edit(b, "deux bis");
      expect(platformTextOf(requests.at(-1)!)).not.toContain(run);
      expect(JSON.stringify(requests.at(-1)!.messages)).toContain(run);
    });

    it("while the path left waits for an answer, with that answer", async () => {
      script((request) =>
        wordsOf(request.messages.at(-1)!) === "facture"
          ? { name: "ask_user", arguments: { questions: [{ question: "Quel pays ?" }] } }
          : "Bien.",
      );
      const q = await said("facture");
      const run = await launchedBy(q);
      await edit(q, "autre chose");
      await shown(q);
      expect(noticesIn(await chat.transcript(id))).toEqual([]);
      await wakeConversation(conversation());
      expect(await headOf()).toBe(q);
      await said("la France");
      expect(platformTextOf(requests.at(-1)!)).toContain(run);
    });

    it("its own living runs and last runs of an agent, not another's", async () => {
      const a = await said("un");
      const b = await said("deux");
      const living = await launchedBy(b, { status: "running", completedAt: null });
      const early = await launchedBy(a, { status: "running", completedAt: null });
      expect((await livingRuns(conversation())).map((run) => run.id).toSorted()).toEqual(
        [living, early].toSorted(),
      );
      const { packageId } = await assistantOf(ctx);
      await launchedBy(b, { packageId, chatEndOwed: false });
      expect(await lastAgentRuns(conversation(), packageId)).toHaveLength(1);
      await edit(b, "deux bis");
      expect((await livingRuns(conversation())).map((run) => run.id)).toEqual([early]);
      expect(await lastAgentRuns(conversation(), packageId)).toEqual([]);
      // Its row still says that something of it runs, whatever the path.
      expect(await chat.session(id)).toMatchObject({ active_runs: 2 });
    });

    it(`${MAX_OPENED_IN_A_ROW} times in a row at most, counted on the path`, async () => {
      const a = await said("un");
      let previousRunId = a;
      for (let i = 0; i < MAX_OPENED_IN_A_ROW; i++) {
        const data = { reason: "runs_ended", text: "", runs: [] };
        previousRunId = (
          await seedMessage(ctx, null, id, {
            previousRunId,
            entries: [
              { kind: "step", type: "reprompt", level: "info", data },
              { kind: "step", type: "turn_end", level: "info", data: { finish_reason: "stop" } },
            ],
          })
        ).id;
      }
      // Told by the wake or by the end of the message before, whichever comes first.
      const run = await launchedBy(previousRunId);
      await wakeConversation(conversation());
      expect(await headOf()).toBe(previousRunId);
      expect(noticesIn(await chat.transcript(id))).toEqual([run]);
      const a2 = await edit(a, "un bis");
      await launchedBy(a2);
      await wakeConversation(conversation());
      expect((await runEnded(await headOf())).previousRunId).toBe(a2);
    });
  });

  it("answers a proposal on the path that made it alone", async () => {
    const assistant = await assistantOf(ctx);
    await said("un");
    const b = await said("deux");
    const card = await createProposal(
      assistant,
      { runId: b, chatSessionId: id },
      { reason: "Vous l'avez demandé", changes: [{ kind: "memory", enabled: false }] },
    );
    const accept = () =>
      getTestApp().request(`/api/orgs/${ctx.orgId}/assistant/proposals/${card.id}/accept`, {
        method: "POST",
        headers: orgOnlyHeaders(ctx),
      });
    const b2 = await edit(b, "deux bis");
    expect(await refusal(await accept())).toEqual({ status: 409, code: "chat_head_moved" });
    const [left] = await db
      .select()
      .from(assistantProposals)
      .where(eq(assistantProposals.id, card.id));
    expect(left).toMatchObject({ status: "open" });
    await shown(b);
    expect((await accept()).status).toBe(200);
    // Its answer is told on that path, not on the other.
    await said("alors ?");
    expect(platformTextOf(requests.at(-1)!)).toContain(card.id);
    await shown(b2);
    await said("et là ?");
    expect(platformTextOf(requests.at(-1)!)).not.toContain(card.id);
  });

  it("counts, marks and deletes all its paths", async () => {
    const a = await said("un");
    const b = await said("deux");
    await edit(b, "deux bis");
    await edit(a, "un bis");
    // What was read stays read: going back is no answer.
    expect((await chat.request(`/sessions/${id}/read`, "PUT")).status).toBe(204);
    await shown(a);
    expect(await chat.session(id)).toMatchObject({ unread: false });
    // Four messages, of 20 tokens each.
    const { usage } = (await chat.session(id)) as { usage: { input_tokens: number } };
    expect(usage.input_tokens).toBeGreaterThanOrEqual(80);
    const listed = (await (await chat.request("/sessions")).json()) as {
      data: { id: string }[];
    };
    expect(listed.data.map((session) => session.id)).toEqual([id]);
    expect((await chat.request(`/sessions/${id}`, "DELETE")).status).toBe(204);
    expect(await db.select().from(runs).where(eq(runs.messageSessionId, id))).toEqual([]);
    const left = await db
      .select()
      .from(transcriptEntries)
      .where(and(eq(transcriptEntries.orgId, ctx.orgId), eq(transcriptEntries.chatSessionId, id)));
    expect(left).toEqual([]);
  });
});
