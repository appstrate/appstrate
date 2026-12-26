// SPDX-License-Identifier: Apache-2.0

/**
 * A message sent while something else changes its conversation or its assistant, on a database where
 * two transactions really overlap: what it was read from, and what it runs on, are what the claim
 * found. One message at a time, whoever sends it: `chat-message-races.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { chatSessions, packages, runs, transcriptEntries } from "@appstrate/db/schema";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { piChatConcurrencyStats } from "../../../src/services/chat-messages/seats.ts";
import { getTestApp } from "../../helpers/app.ts";
import { assistantOf } from "../../helpers/assistant.ts";
import { createTestContext, orgOnlyHeaders, type TestContext } from "../../helpers/auth.ts";
import { chatOf, messageOf, scriptChat, textOf, type ModelRequest } from "../../helpers/chat.ts";
import { truncateAll } from "../../helpers/db.ts";
import { flushRedis } from "../../helpers/redis.ts";
import { END, said, seedConversation, seedMessage } from "../../helpers/message-fixtures.ts";
import { heldTransactions, waitsOn } from "../../helpers/pg-locks.ts";
import { waitUntil } from "../../helpers/run-connection-fixtures.ts";
import { hang, runEnded, seedScriptedModel } from "../../helpers/scripted-model.ts";
import { describeRequiresPostgres } from "../../helpers/tier.ts";

const wordsOf = (message: ModelRequest["messages"][number]) =>
  textOf(message).replace(/^[\s\S]*<\/appstrate_context>\s*/, "");

describeRequiresPostgres("a message and another change at once", () => {
  let ctx: TestContext;
  let chat: ReturnType<typeof chatOf>;
  let id: string;
  let restore: () => void;

  function script(...args: Parameters<typeof scriptChat>) {
    restore();
    const scripted = scriptChat(...args);
    restore = scripted.restore;
    return scripted;
  }

  beforeEach(async () => {
    restore = () => {};
    await truncateAll();
    ctx = await createTestContext();
    chat = chatOf(ctx);
    await seedScriptedModel(ctx.orgId);
    await assistantOf(ctx);
    id = await seedConversation(ctx);
  });

  const { holding, releaseAll } = heldTransactions();
  afterEach(async () => {
    await releaseAll();
    restore();
  });

  /** An ended message of the conversation, which becomes its head. */
  const message = async (text: string, previousRunId: string | null, at = id) => {
    const { packageId } = await assistantOf(ctx);
    const entries = [said("user", text), said("assistant", `re ${text}`), END];
    return (await seedMessage(ctx, packageId, at, { previousRunId, entries })).id;
  };
  const showing = (headRunId: string, at = id) =>
    db.update(chatSessions).set({ headRunId }).where(eq(chatSessions.id, at));

  describe("the version on screen changing", () => {
    let base: string;
    let old: string;
    let recent: string;

    beforeEach(async () => {
      base = await message("base", null);
      old = await message("ancien", base);
      recent = await message("nouveau", base);
      script(() => "Bien.");
    });

    /** Sends while a transaction holds the conversation and moves its head from `from` to `to`. */
    async function sentDuring(from: string, to: string, extra: Record<string, unknown> = {}) {
      await showing(from);
      const { requests } = script(() => "Bien.");
      const moving = await holding((tx) =>
        tx.update(chatSessions).set({ headRunId: to }).where(eq(chatSessions.id, id)),
      );
      const sending = chat.send(id, "suite", extra);
      await waitsOn(moving.pid);
      // What is read beside the conversation's row has been read by then, before the move.
      await Bun.sleep(100);
      await moving.release();
      const response = await sending;
      expect(response.status, await response.clone().text()).toBe(202);
      const run = await chat.ended(id);
      return {
        previousRunId: run.previousRunId,
        read: requests[0]!.messages.filter(({ role }) => role === "user").map(wordsOf),
      };
    }

    for (const [name, extra] of [
      ["with no head", () => ({})],
      ["from a tab on a common ancestor", () => ({ head_turn_id: base })],
    ] as const) {
      it(`${name}: the model reads the version the message goes on from`, async () => {
        expect(await sentDuring(old, recent, extra())).toEqual({
          previousRunId: recent,
          read: ["base", "nouveau", "suite"],
        });
        await showing(recent);
        expect(await sentDuring(recent, old, extra())).toEqual({
          previousRunId: old,
          read: ["base", "ancien", "suite"],
        });
      });
    }
  });

  it("the assistant deleted between the reading and the claim: sent again, to the next one", async () => {
    const { requests } = script(() => "Bien.");
    const head = await message("base", null);
    const { packageId } = await assistantOf(ctx);
    const deleting = await holding((tx) => tx.delete(packages).where(eq(packages.id, packageId)));
    const sending = chat.send(id, "suite");
    await waitsOn(deleting.pid);
    await deleting.release();
    const response = await sending;
    const { code } = (await response.json()) as { code?: string };
    expect({ status: response.status, code }).toEqual({
      status: 409,
      code: "chat_turn_scope_changed",
    });
    expect(requests).toEqual([]);
    expect((await chat.row(id))!.headRunId).toBe(head);
    expect(piChatConcurrencyStats().active).toBe(0);
    // Sent again, it is answered by the one the person has now.
    const again = await chat.say(id, "suite");
    expect(again.status).toBe("success");
    expect(again.packageId).toBe((await assistantOf(ctx)).packageId);
    expect(again.packageId).not.toBe(packageId);
  });

  describe("an answer to a question", () => {
    const ROUNDS = 20;
    const CALL = "call_country";
    const question: TranscriptEntryBody[] = [
      said("user", "prépare la facture"),
      {
        kind: "message",
        role: "assistant",
        parts: [
          {
            type: "tool_call",
            id: CALL,
            name: "ask_user",
            question: true,
            arguments: {
              questions: [
                { question: "Pays ?", choices: [{ label: "France" }, { label: "Canada" }] },
              ],
            },
          },
        ],
      },
      END,
    ];

    interface Round {
      at: string;
      /** The message before the one that asks, and another version of that one. */
      base: string;
      other: string;
      asking: string;
      answer: (label: string) => Response | Promise<Response>;
    }

    /**
     * `ROUNDS` conversations waiting for an answer, each given one with something else beside it, sent
     * from before it to after it. The model is held until both are answered.
     */
    async function rounds(
      beside: (round: Round) => Response | Promise<Response>,
      check: (round: Round, codes: { status: number; code?: string }[]) => Promise<void>,
    ) {
      const { packageId } = await assistantOf(ctx);
      for (let i = 0; i < ROUNDS; i++) {
        // The person's messages of a minute are counted.
        await flushRedis();
        const gate = Promise.withResolvers<void>();
        script(async (_request, signal) => {
          await Promise.race([gate.promise, hang(signal)]);
          return "Bien.";
        });
        const at = await seedConversation(ctx);
        const base = await message("base", null, at);
        const other = await message("autre", base, at);
        const asking = (
          await seedMessage(ctx, packageId, at, { previousRunId: base, entries: question })
        ).id;
        const round: Round = {
          at,
          base,
          other,
          asking,
          answer: (label) =>
            chat.post(at, {
              answer: { turn_id: asking, call_id: CALL, answers: [{ choices: [label] }] },
            }),
        };
        const lead = (i - ROUNDS / 2) * 3;
        const responses = await Promise.all([
          Bun.sleep(Math.max(0, -lead)).then(() => round.answer("France")),
          Bun.sleep(Math.max(0, lead)).then(() => beside(round)),
        ]);
        const codes = await Promise.all(
          responses.map(async (response) => {
            const text = await response.text();
            const { code } = text ? (JSON.parse(text) as { code?: string }) : {};
            return { status: response.status, ...(code ? { code } : {}) };
          }),
        );
        gate.resolve();
        await chat.ended(at);
        await check(round, codes);
        await expectWhole(at);
      }
    }

    /** Every message over, ended once, and each question answered once at most on each path. */
    async function expectWhole(at: string) {
      const messages = await db.select().from(runs).where(eq(runs.messageSessionId, at));
      const entries = await db
        .select({ turnId: transcriptEntries.turnId, entry: transcriptEntries.entry })
        .from(transcriptEntries)
        .where(eq(transcriptEntries.chatSessionId, at));
      for (const run of messages) {
        expect(run.status === "running").toBe(false);
        const own = entries.flatMap(({ turnId, entry }) => (turnId === run.id ? [entry] : []));
        const ends = own.filter((entry) => entry.kind === "step" && entry.type === "turn_end");
        expect(ends).toHaveLength(1);
        const answers = own.filter((entry) => entry.kind === "message" && entry.role === "tool");
        expect(answers.length).toBeLessThanOrEqual(1);
      }
      return messages;
    }
    const messagesOf = (at: string) => db.select().from(runs).where(eq(runs.messageSessionId, at));

    it("and another: one opens a message, the other is told which or to wait", async () => {
      await rounds(
        ({ answer }) => answer("Canada"),
        async ({ at, asking }, codes) => {
          expect(codes.filter(({ status }) => status === 202)).toHaveLength(1);
          const loser = codes.find(({ status }) => status !== 202)!;
          if (loser.status !== 200) {
            expect(loser).toEqual({ status: 409, code: "chat_turn_in_flight" });
          }
          const messages = await messagesOf(at);
          expect(messages.filter((run) => run.previousRunId === asking)).toHaveLength(1);
        },
      );
    }, 30_000);

    it("and a typed message: one of them answers it", async () => {
      await rounds(
        ({ at }) => chat.send(at, "la Suisse"),
        async ({ at, asking }, codes) => {
          expect(codes.filter(({ status }) => status === 202)).toHaveLength(1);
          const loser = codes.find(({ status }) => status !== 202)!;
          if (loser.status !== 200) {
            expect(loser).toEqual({ status: 409, code: "chat_turn_in_flight" });
          }
          const messages = await messagesOf(at);
          expect(messages.filter((run) => run.previousRunId === asking)).toHaveLength(1);
        },
      );
    }, 30_000);

    it("and a stop: its message is stopped, or was not there yet", async () => {
      await rounds(
        ({ at }) => chat.request(`/sessions/${at}/stop`, "POST"),
        async ({ at, asking }, [answered, stopped]) => {
          expect(answered!.status).toBe(202);
          expect(stopped!.status).toBe(204);
          const next = (await messagesOf(at)).find((run) => run.previousRunId === asking)!;
          expect(["success", "cancelled"]).toContain(next.status);
          expect(await chat.session(at)).toMatchObject({ generating: false });
        },
      );
    }, 30_000);

    it("and an edit of the message that asked: one path or the other", async () => {
      await rounds(
        ({ at, asking }) =>
          chat.post(at, {
            message: messageOf("autre chose"),
            replaces_turn_id: asking,
            head_turn_id: asking,
          }),
        async ({ at, base, other, asking }, codes) => {
          expect(codes.filter(({ status }) => status === 202)).toHaveLength(1);
          const loser = codes.find(({ status }) => status !== 202)!;
          expect(loser.status).toBe(409);
          expect(["chat_turn_in_flight", "chat_head_moved"]).toContain(loser.code!);
          const head = (await messagesOf(at)).find(
            (run) => ![base, other, asking].includes(run.id),
          )!;
          expect(head.previousRunId).toBe(codes[0]!.status === 202 ? asking : base);
          expect((await chat.row(at))!.headRunId).toBe(head.id);
        },
      );
    }, 30_000);

    it("and a change of version: answered where it was asked, or not at all", async () => {
      await rounds(
        ({ at, asking, other }) =>
          chat.request(`/sessions/${at}/head`, "PUT", { turn_id: other, head_turn_id: asking }),
        async ({ at, asking, other }, [answered, moved]) => {
          const next = (await messagesOf(at)).filter((run) => run.previousRunId === asking);
          const head = (await chat.row(at))!.headRunId;
          if (answered!.status === 202) {
            expect(moved!.status).toBe(409);
            expect(next.map((run) => run.id)).toEqual([head!]);
          } else {
            expect({ answered, moved: moved!.status }).toMatchObject({
              answered: { status: 409 },
              moved: 200,
            });
            expect(next).toEqual([]);
            expect(head).toBe(other);
          }
        },
      );
    }, 30_000);
  });

  it("the organization, whose deletion is refused until the message has ended", async () => {
    const deletion = () =>
      getTestApp().request(`/api/orgs/${ctx.orgId}`, {
        method: "DELETE",
        headers: orgOnlyHeaders(ctx),
      });
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    script(async (_request, signal) => {
      entered.resolve();
      await Promise.race([gate.promise, hang(signal)]);
      return "Bien.";
    });
    const runId = await chat.accepted(id, "bonjour");
    await entered.promise;
    const refused = await deletion();
    expect({ status: refused.status, body: await refused.json() }).toMatchObject({
      status: 400,
      body: { detail: expect.stringContaining("runs are in progress") },
    });
    gate.resolve();
    expect(await runEnded(runId)).toMatchObject({ status: "success" });
    await waitUntil("its seat", async () => piChatConcurrencyStats().active === 0);
    expect((await deletion()).status).toBe(204);
    expect(await db.select().from(runs)).toEqual([]);
    expect(await db.select().from(transcriptEntries)).toEqual([]);
  });
});
