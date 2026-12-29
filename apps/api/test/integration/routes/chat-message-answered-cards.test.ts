// SPDX-License-Identifier: Apache-2.0

/**
 * The message the platform opens when the person answers a change of settings their assistant
 * proposed: when it opens, what it tells, and what leaves it closed. Cards are answered through
 * the API, by which the conversation goes on; only the model provider is scripted.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { assistantProposals, orgModels, runs, schedules } from "@appstrate/db/schema";
import { _resetCacheForTesting } from "@appstrate/env";
import { VIEW_AS_HEADER } from "@appstrate/core/permissions";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { ProposalNotice } from "@appstrate/shared-types/chat/run-notice";
import {
  proposeSettingsSchema,
  type ChangeRequest,
} from "../../../src/services/assistant/change-requests.ts";
import type { Assistant } from "../../../src/services/assistant/assistant.ts";
import { createProposal, type ProposalWire } from "../../../src/services/assistant/proposals.ts";
import { OWED_CARD_MS, owedCards } from "../../../src/services/chat-messages/owed-cards.ts";
import { MESSAGE_WAIT_MS } from "../../../src/services/chat-messages/owed-runs.ts";
import { acquirePiChatSlot, type PiChatSlot } from "../../../src/services/chat-messages/seats.ts";
import * as wakes from "../../../src/services/chat-messages/wake.ts";
import {
  MAX_OPENED_IN_A_ROW,
  sweepOwedConversations,
  wakeConversation,
} from "../../../src/services/chat-messages/wake.ts";
import {
  _resetShutdownGateForTesting,
  beginShutdownDrain,
} from "../../../src/middleware/shutdown-gate.ts";
import { defaultModel } from "../../../src/services/org-models.ts";
import { getTestApp } from "../../helpers/app.ts";
import { assistantOf } from "../../helpers/assistant.ts";
import { orgOnlyHeaders, type TestContext } from "../../helpers/auth.ts";
import {
  chatOf,
  lastUserText,
  messageOf,
  noticesOf,
  platformTextOf,
  seedChat,
  toolNames,
  useChatScript,
  type ModelRequest,
} from "../../helpers/chat.ts";
import {
  bearerApiKeyAuth,
  seedProxyConnection,
  seedProxyIntegration,
} from "../../helpers/credential-proxy-fixtures.ts";
import { db } from "../../helpers/db.ts";
import { apiIntegrationManifest } from "../../helpers/integration-manifests.ts";
import { END, seedLaunchedRun, seedMessage } from "../../helpers/message-fixtures.ts";
import { waitUntil } from "../../helpers/run-connection-fixtures.ts";
import { runEnded } from "../../helpers/scripted-model.ts";

const CRM = "@acme/crm";
const BOOKS = "@acme/books";

const give = (
  more: Partial<Extract<ChangeRequest, { kind: "integration" }>> = {},
): ChangeRequest => ({
  kind: "integration",
  action: "set",
  id: CRM,
  tools: ["api_call"],
  ...more,
});
const DAILY: ChangeRequest = {
  kind: "schedule",
  action: "create",
  name: "Morning",
  request: "Sum up the new leads",
  cron_expression: "0 8 * * *",
  timezone: "America/Toronto",
};

/** The steps by which the platform opened a message. */
const opened = (entries: readonly PublicTranscriptEntry[]) =>
  entries.flatMap((entry) => (entry.kind === "step" && entry.type === "reprompt" ? [entry] : []));
const cardNoticesOf = (entries: readonly PublicTranscriptEntry[]) =>
  entries.flatMap((entry) =>
    entry.kind === "step" && entry.data.proposal_notice
      ? [entry.data.proposal_notice as ProposalNotice]
      : [],
  );
/** How many times a request tells the answer given to `card`, the whole conversation read. */
const tellings = (request: ModelRequest, card: ProposalWire) =>
  JSON.stringify(request.messages).split(`${card.id} (`).length - 1;

const later = () => new Date(Date.now() + 1_000);

describe("a card the person answered", () => {
  let ctx: TestContext;
  let assistant: Assistant;
  let chat: ReturnType<typeof chatOf>;
  let id: string;
  const script = useChatScript();
  const seats: PiChatSlot[] = [];

  beforeEach(async () => {
    let modelId: string;
    ({ ctx, chat, id, modelId } = await seedChat());
    await defaultModel.setDefault(ctx.orgId, modelId);
    assistant = await assistantOf(ctx);
    for (const name of [CRM, BOOKS]) await seedIntegration(name);
    script(() => "D'accord.");
    await chat.say(id, "regarde mes clients");
  });
  afterEach(() => {
    freeSeats();
    delete process.env.CHAT_PI_MAX_CONCURRENCY;
    _resetCacheForTesting();
  });

  /** On in the person's space, with an account, and not on the list. */
  async function seedIntegration(name: string) {
    const home = { ...ctx, defaultSpaceId: assistant.scope.spaceId };
    await seedProxyIntegration(
      home,
      apiIntegrationManifest({
        name,
        displayName: name,
        auths: { primary: bearerApiKeyAuth(["https://crm.example.com/**"]) },
        apiCall: { authKey: "primary" },
      }),
    );
    await seedProxyConnection(home, name, "primary", { token: "t" });
  }

  const fillSeats = () => {
    for (let seat = acquirePiChatSlot(); seat; seat = acquirePiChatSlot()) seats.push(seat);
  };
  const freeSeats = () => {
    for (const seat of seats.splice(0)) seat.release();
  };

  const ref = () => ({ orgId: ctx.orgId, sessionId: id });
  const head = async () => (await chat.row(id))!.headRunId!;
  /** A card of the conversation's last message, or of `runId`. */
  const propose = async (changes: ChangeRequest[], runId?: string): Promise<ProposalWire> =>
    createProposal(
      assistant,
      { runId: runId ?? (await head()), chatSessionId: id },
      proposeSettingsSchema.parse({ changes, reason: "To read the clients" }),
    );
  async function decide(
    card: ProposalWire,
    answer: "accept" | "refuse",
    outcome: ProposalWire["status"] = answer === "accept" ? "applied" : "refused",
  ) {
    const response = await getTestApp().request(
      `/api/orgs/${ctx.orgId}/assistant/proposals/${card.id}/${answer}`,
      { method: "POST", headers: orgOnlyHeaders(ctx) },
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const { status } = (await response.json()) as ProposalWire;
    expect(status).toBe(outcome);
  }
  const accept = (card: ProposalWire) => decide(card, "accept");
  /** The one message `answer` opens, which tells `card` once. */
  async function opensOn(card: ProposalWire, answer: () => Promise<void>) {
    const { requests } = script(() => "Vu.");
    const before = await head();
    await answer();
    await next(before);
    await nothingOpens();
    expect(requests).toHaveLength(1);
    expect(tellings(requests[0]!, card)).toBe(1);
    return requests[0]!;
  }
  /** Accepted by a process that dies before the conversation goes on. */
  async function acceptAndDie(...cards: ProposalWire[]) {
    // No seat for the wake: it leaves the card owed, as a death would.
    fillSeats();
    const wake = spyOn(wakes, "wakeConversation");
    try {
      for (const card of cards) await accept(card);
      const refusals = await Promise.all(
        wake.mock.results.map(({ value }) => value as ReturnType<typeof wakes.wakeConversation>),
      );
      expect(refusals.map((refusal) => refusal?.code)).toEqual(cards.map(() => "chat_capacity"));
    } finally {
      wake.mockRestore();
    }
    freeSeats();
    expect(cardNoticesOf(await chat.transcript(id))).toEqual([]);
  }
  /** Accepted `ms` ago, as the row says. */
  const decidedAgo = (card: ProposalWire, ms: number) =>
    db
      .update(assistantProposals)
      .set({ decidedAt: new Date(Date.now() - ms) })
      .where(eq(assistantProposals.id, card.id));
  const stop = async () =>
    expect((await chat.request(`/sessions/${id}/stop`, "POST")).status).toBeLessThan(300);

  /** The next message, once it has ended. */
  async function next(before: string) {
    await waitUntil("the next message", async () => (await head()) !== before);
    return runEnded(await head());
  }
  /** Nothing opens, nor does the sweep find anything: the head stays, `notices` were posted. */
  async function nothingOpens(notices = 0) {
    const before = await head();
    await runEnded(before);
    await Bun.sleep(150);
    await wakeConversation(ref());
    await sweepOwedConversations(later());
    expect(await head()).toBe(before);
    expect(cardNoticesOf(await chat.transcript(id))).toHaveLength(notices);
  }

  it("opens one message at once in an idle conversation, which tells it once and holds the tool", async () => {
    const card = await propose([give()]);
    const { requests } = script(() => "Voici vos clients.");
    const before = await head();
    await accept(card);
    expect(await next(before)).toMatchObject({ status: "success", previousRunId: before });
    await nothingOpens();

    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(toolNames(request!)).toContain("acme_crm__api_call");
    expect(platformTextOf(request!)).toContain(`${card.id} (integration:${CRM})`);
    expect(tellings(request!, card)).toBe(1);
    expect(lastUserText(request!)).toContain(
      "What they accepted holds from this message on: you have the tools it gives you",
    );
    const [step, ...others] = opened(await chat.transcript(id));
    expect(others).toEqual([]);
    expect(step!.data).toMatchObject({ reason: "proposal_answered" });
    expect(step!.data).not.toHaveProperty("runs");

    // The next message does not hear of it again.
    await chat.say(id, "merci");
    expect(platformTextOf(requests[1]!)).not.toContain(card.id);
  });

  it("waits for the end of the message being written, then opens one for all that was owed", async () => {
    const cards = [await propose([give()]), await propose([give({ id: BOOKS })])];
    const held = script.held();
    const writing = await chat.accepted(id, "et les factures ?");
    await held.entered;
    for (const card of cards) await accept(card);
    const { id: runId } = await seedLaunchedRun(ctx, id, {
      status: "success",
      completedAt: new Date(),
    });
    await Bun.sleep(100);
    expect(await head()).toBe(writing);
    held.open();
    await next(writing);
    await nothingOpens();

    expect(held.requests).toHaveLength(2);
    for (const card of cards) {
      expect(tellings(held.requests[0]!, card)).toBe(0);
      expect(tellings(held.requests[1]!, card)).toBe(1);
    }
    expect(toolNames(held.requests[1]!)).toContain("acme_books__api_call");
    const prompt = lastUserText(held.requests[1]!);
    expect(prompt).toContain(runId);
    expect(prompt).toContain("The user answered a change of your settings");
    const steps = opened(await chat.transcript(id));
    expect(steps.map(({ data }) => data)).toMatchObject([
      { reason: "runs_ended", runs: [{ id: runId }] },
    ]);
    expect(noticesOf(await chat.transcript(id))).toEqual([]);
  });

  it("opens one message for two cards, whoever sees them first", async () => {
    const cards = [await propose([give()]), await propose([give({ id: BOOKS })])];
    await acceptAndDie(...cards);
    const { requests } = script(() => "Vu.");
    const before = await head();
    await Promise.all(Array.from({ length: 4 }, () => wakeConversation(ref())));
    await next(before);
    await nothingOpens();
    expect(requests).toHaveLength(1);
    for (const card of cards) expect(tellings(requests[0]!, card)).toBe(1);
  });

  it("tells each of two cards accepted at once in one message alone", async () => {
    const cards = [await propose([give()]), await propose([give({ id: BOOKS })])];
    const { requests } = script(() => "Vu.");
    await Promise.all(cards.map(accept));
    await waitUntil("both told", async () => {
      await runEnded(await head());
      return (await owedCards(ref())).length === 0;
    });
    await nothingOpens();
    for (const card of cards) {
      expect(requests.filter((r) => platformTextOf(r).includes(card.id))).toHaveLength(1);
    }
  });

  it("opens one message when one card is accepted twice at once", async () => {
    const card = await propose([give()]);
    const { requests } = script(() => "Vu.");
    const before = await head();
    await Promise.all([accept(card), accept(card)]);
    await next(before);
    await nothingOpens();
    expect(requests).toHaveLength(1);
  });

  it("opens nothing once the person wrote after answering: their message tells it", async () => {
    const card = await propose([give()]);
    await acceptAndDie(card);
    const { requests } = script(() => "Vu.");
    await chat.say(id, "alors ?");
    await nothingOpens();
    expect(requests).toHaveLength(1);
    expect(tellings(requests[0]!, card)).toBe(1);
  });

  it("opens nothing when the person then stops the message being written", async () => {
    const card = await propose([give()]);
    const held = script.held();
    await chat.accepted(id, "et les factures ?");
    await held.entered;
    await accept(card);
    await stop();
    expect(await chat.ended(id)).toMatchObject({ status: "cancelled" });
    await nothingOpens();
    // Told all the same, by the message they send next.
    const { requests } = script(() => "Vu.");
    await chat.say(id, "reprends");
    expect(tellings(requests[0]!, card)).toBe(1);
  });

  it("opens one when they stopped the message before answering", async () => {
    const card = await propose([give()]);
    const held = script.held();
    const stopped = await chat.accepted(id, "et les factures ?");
    await held.entered;
    await stop();
    await runEnded(stopped);
    const { requests } = script(() => "Vu.");
    await accept(card);
    await next(stopped);
    await nothingOpens();
    expect(requests).toHaveLength(1);
    expect(tellings(requests[0]!, card)).toBe(1);
  });

  it("opens nothing while a question waits for the person's answer, which tells it", async () => {
    const card = await propose([give()]);
    script(() => ({
      name: "ask_user",
      arguments: {
        questions: [{ question: "Which year?", choices: [{ label: "2025" }, { label: "2026" }] }],
      },
    }));
    await chat.say(id, "et les factures ?");
    await accept(card);
    await nothingOpens();
    const { requests } = script(() => "Vu.");
    await chat.say(id, "2026");
    expect(tellings(requests[0]!, card)).toBe(1);
    await nothingOpens();
  });

  it("opens one on a refused card, which gives nothing", async () => {
    const card = await propose([give()]);
    const request = await opensOn(card, () => decide(card, "refuse"));
    expect(platformTextOf(request)).toContain(
      `${card.id} (integration:${CRM}): the person refused it`,
    );
    expect(lastUserText(request)).toContain("What they refused stays as it was");
    expect(toolNames(request)).not.toContain("acme_crm__api_call");
  });

  it("opens one on a card that holds a schedule", async () => {
    const card = await propose([give(), DAILY]);
    const request = await opensOn(card, () => accept(card));
    expect(await db.$count(schedules)).toBe(1);
    expect(lastUserText(request)).toContain("a schedule does its work at its own time, not now");
  });

  it("opens one on a card that changes no integration, and on one accepted too late", async () => {
    const card = await propose([{ kind: "instructions", text: "Be brief." }]);
    const late = await propose([{ kind: "instructions", text: "Be thorough." }]);
    await opensOn(card, () => accept(card));
    const request = await opensOn(late, () => decide(late, "accept", "out_of_date"));
    expect(platformTextOf(request)).toContain("accepted it too late");
  });

  it("opens one on a card that narrows an integration, or takes it away", async () => {
    await acceptAndDie(await propose([give({ access: "write" })]));
    await chat.say(id, "merci");
    const narrowed = await propose([give({ access: "read" })]);
    await opensOn(narrowed, () => accept(narrowed));
    const removed = await propose([{ kind: "integration", action: "remove", id: CRM }]);
    const request = await opensOn(removed, () => accept(removed));
    expect(toolNames(request)).not.toContain("acme_crm__api_call");
  });

  it("opens nothing for a card on a path left behind, until the person comes back to it", async () => {
    const left = await chat.say(id, "et les factures ?");
    const card = await propose([give()]);
    const other = await chat.open(id, {
      message: messageOf("et les devis ?"),
      replaces_turn_id: left.id,
      head_turn_id: left.id,
    });
    const show = async (turnId: string) => {
      const body = { turn_id: turnId, head_turn_id: await head() };
      const response = await chat.request(`/sessions/${id}/head`, "PUT", body);
      expect(response.status, await response.clone().text()).toBe(200);
    };
    await show(left.id);
    await acceptAndDie(card);
    await show(other.id);
    const { requests } = script(() => "Vu.");
    await nothingOpens();
    expect(requests).toEqual([]);
    await show(left.id);
    await sweepOwedConversations(later());
    await next(left.id);
    expect(tellings(requests[0]!, card)).toBe(1);
  });

  it("opens one for an old card answered after later messages", async () => {
    const card = await propose([give()]);
    for (const text of ["un", "deux"]) await chat.say(id, text);
    const { requests } = script(() => "Vu.");
    const before = await head();
    await accept(card);
    await next(before);
    await nothingOpens();
    expect(requests).toHaveLength(1);
    expect(tellings(requests[0]!, card)).toBe(1);
  });

  it("opens nothing after a message sent under a role preview", async () => {
    const card = await propose([give()]);
    const persona = `org_role=member; space=${ctx.defaultSpaceId}; role=preset:operator`;
    await chatOf(ctx, { [VIEW_AS_HEADER]: persona }).say(id, "bonjour");
    await accept(card);
    await nothingOpens();
  });

  it("restarts the count of the messages opened in a row, told with a run's end or alone", async () => {
    const card = await propose([give()]);
    const another = await propose([give({ id: BOOKS })]);
    const endRun = async () => {
      await seedLaunchedRun(ctx, id, { status: "success", completedAt: new Date() });
      await wakeConversation(ref());
    };
    let previousRunId = await head();
    for (let i = 0; i < MAX_OPENED_IN_A_ROW; i++) {
      const data = { reason: "runs_ended", text: "", runs: [] };
      const message = await seedMessage(ctx, assistant.packageId, id, {
        previousRunId,
        startedAt: new Date(),
        entries: [{ kind: "step", type: "reprompt", level: "info", data }, END],
      });
      previousRunId = message.id;
    }
    const { requests } = script(() => "Vu.");
    await acceptAndDie(card);
    await endRun();
    await next(previousRunId);
    const both = await head();
    await endRun();
    await next(both);
    const alone = await head();
    await accept(another);
    await next(alone);
    expect(requests).toHaveLength(3);
    const steps = opened(await chat.transcript(id));
    expect(steps.slice(-3).map(({ data }) => data.reason)).toEqual([
      "runs_ended",
      "runs_ended",
      "proposal_answered",
    ]);
    await nothingOpens();
  });

  describe("by a process that dies before the message", () => {
    it("is found by the sweep of another, which opens one", async () => {
      const card = await propose([give()]);
      const before = await head();
      await acceptAndDie(card);
      const { requests } = script(() => "Vu.");
      // Its own process is left the first seconds.
      await sweepOwedConversations();
      expect(await head()).toBe(before);
      await Promise.all([sweepOwedConversations(later()), sweepOwedConversations(later())]);
      await next(before);
      await nothingOpens();
      expect(requests).toHaveLength(1);
      expect(tellings(requests[0]!, card)).toBe(1);
    });

    it("is left to the next one while this one stops", async () => {
      const card = await propose([give()]);
      await acceptAndDie(card);
      const before = await head();
      beginShutdownDrain();
      try {
        await wakeConversation(ref());
        expect(await head()).toBe(before);
      } finally {
        _resetShutdownGateForTesting();
      }
      expect(await owedCards(ref())).toEqual([card.id]);
    });

    it("is no longer looked for past a day", async () => {
      const card = await propose([give()]);
      await acceptAndDie(card);
      // The last message was before.
      await db
        .update(runs)
        .set({ startedAt: new Date(Date.now() - 2 * OWED_CARD_MS) })
        .where(inArray(runs.id, [await head()]));
      await decidedAgo(card, OWED_CARD_MS + 1_000);
      expect(await owedCards(ref())).toEqual([]);
    });
  });

  describe("when no message can be opened", () => {
    /** One notice, saying `reason`, which leaves nothing owed. */
    async function noticed(cards: ProposalWire[], reason: string | undefined) {
      await waitUntil(
        "the notice",
        async () => cardNoticesOf(await chat.transcript(id)).length > 0,
      );
      const [notice] = cardNoticesOf(await chat.transcript(id));
      expect(notice!.proposal_ids.toSorted()).toEqual(cards.map((card) => card.id).toSorted());
      expect(notice!.reason as string | undefined).toBe(reason);
      expect(await owedCards(ref())).toEqual([]);
      expect(await chat.session(id)).toMatchObject({ unread: true });
      await nothingOpens(1);
    }

    it("says the organization has no model left, then lets the next message tell it", async () => {
      const card = await propose([give()]);
      const models = await db.select().from(orgModels);
      await db.delete(orgModels);
      await accept(card);
      await noticed([card], "no_model");

      await db.insert(orgModels).values(models);
      const { requests } = script(() => "Vu.");
      await chat.say(id, "alors ?", { modelId: models[0]!.id });
      expect(requests).toHaveLength(1);
      expect(tellings(requests[0]!, card)).toBe(1);
      expect(JSON.stringify(requests[0])).not.toContain("proposal_notice");
    });

    it("says a seat never came, once for all the cards, after the wait of an ended run", async () => {
      const cards = [await propose([give()]), await propose([give({ id: BOOKS })])];
      await acceptAndDie(...cards);
      await db
        .update(runs)
        .set({ startedAt: new Date(Date.now() - 2 * MESSAGE_WAIT_MS) })
        .where(eq(runs.id, await head()));
      for (const card of cards) await decidedAgo(card, MESSAGE_WAIT_MS + 1_000);
      fillSeats();
      await sweepOwedConversations();
      await noticed(cards, undefined);
    });
  });
});
