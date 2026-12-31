// SPDX-License-Identifier: Apache-2.0

/**
 * A send refused because another turn took the conversation first (ended runs start one on their
 * own): it goes back in the queue whole and leaves once that turn ends. The runtime and the queue's
 * flush are the page's own, mounted without its DOM, over a scripted `POST /chat`. The agent a
 * retry launches is read off that same runtime.
 */

import { describe, expect, it } from "bun:test";
import type { CompleteAttachment } from "@assistant-ui/react";
import { AGENT_DIRECTIVE, serializeDirective } from "@appstrate/shared-types/chat/directives";
import { agentOfTurn } from "../src/ui/agent-prompt-part.ts";
import { resumeMessage } from "../src/ui/auth-offer.ts";
import { NEW_DRAFT_KEY } from "../src/ui/use-conversation-runtime.ts";
import { useQueueFlush } from "../src/ui/use-queue-flush.ts";
import { SESSION, conversationHarness, type Page } from "./conversation-fixture.tsx";
import { testDrafts } from "./test-host.ts";
import { assistantEntry, stepEntry, turnEndEntry, userEntry } from "./thread-fixture.tsx";

const openConversation = conversationHarness();

const AGENT = serializeDirective({ type: AGENT_DIRECTIVE, label: "Rédacteur", id: "run-writer" });
const FILE: CompleteAttachment = {
  id: "att_1",
  type: "document",
  name: "contrat.pdf",
  contentType: "application/pdf",
  status: { type: "complete" },
  content: [
    { type: "file", data: "upload://upl_1", mimeType: "application/pdf", filename: "contrat.pdf" },
  ],
};

class Refused extends Error {
  readonly status: number;
  constructor(readonly code: string) {
    super(code);
    this.status = code === "message_too_large" ? 400 : 409;
  }
}

/** In place of a refusal's code: the send's answer never reaches the page. */
const LOST = "";

function Flush({ page }: { page: Page }) {
  useQueueFlush(page.messageQueue);
  return null;
}

const ANSWERED = [userEntry("1", "lance"), assistantEntry("2", "lancé"), turnEndEntry("3")];

type Answer = string | undefined | Promise<string | undefined>;

/** The open conversation, after one answered turn; `refusals` answer its first sends, `undefined` for one accepted. */
const open = (...refusals: Answer[]) => openAs({ entries: ANSWERED }, ...refusals);

async function openAs(
  given: Pick<Parameters<typeof openConversation>[0], "entries" | "isNew" | "host">,
  ...refusals: Answer[]
) {
  const sent: { text: string; files: unknown[]; metadata: unknown; agents: unknown[] }[] = [];
  const stops: string[] = [];
  const answer = async (path: string, init: RequestInit | undefined) => {
    if (path.endsWith("/stop")) {
      stops.push(path);
      return new Response(null, { status: 204 });
    }
    if (!path.endsWith("/chat")) return Response.json({ object: "list", data: [], hasMore: false });
    const { message } = JSON.parse(String(init?.body)) as {
      message: { parts: Record<string, unknown>[]; metadata?: unknown };
    };
    sent.push({
      text: message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""),
      files: message.parts.filter((part) => part.type === "file").map((part) => part.url),
      agents: message.parts
        .filter((part) => part.type !== "text" && part.type !== "file")
        .map((part) => part.data),
      metadata: message.metadata,
    });
    const code = await refusals.shift();
    if (code === LOST) throw new TypeError("network error");
    if (code) throw new Refused(code);
    return Response.json({ user_entry_id: "100", uploads: [] }, { status: 202 });
  };

  const conversation = await openConversation({
    ...given,
    answer,
    children: (page) => <Flush page={page} />,
  });
  const { page, sources } = conversation;
  return {
    ...conversation,
    sent,
    stops,
    send: (message: Parameters<ReturnType<Page["aui"]["thread"]>["append"]>[0]) =>
      conversation.act(() => page.aui.thread().append(message)),
    queued: () => page.messageQueue.getSnapshot().items.map((item) => item.text),
    userMessages: () => sources().filter((message) => message.role === "user").length,
    showsRefusal: () => sources().some((message) => message.refused),
  };
}

const text = (content: string) => ({ content: [{ type: "text" as const, text: content }] });
const wokenTurn = [
  stepEntry("10", "reprompt", { reason: "runs_ended", runs: [{ id: "run_1" }] }),
  assistantEntry("11", "le run est fini"),
];
const IN_FLIGHT = "chat_turn_in_flight";

describe("a send refused because a turn is in flight", () => {
  it("waits in the queue with no error, and leaves once when that turn ends", async () => {
    const c = await open(IN_FLIGHT);
    await c.send(text("et ceci"));
    expect(c.queued()).toEqual(["et ceci"]);
    expect(c.userMessages()).toBe(1);
    expect(c.showsRefusal()).toBe(false);
    expect(c.running()).toBe(true);

    await c.receive(...wokenTurn);
    expect(c.sent).toHaveLength(1);
    await c.receive(turnEndEntry("12"));
    expect(c.sent.map((send) => send.text)).toEqual(["et ceci", "et ceci"]);
    expect(c.queued()).toEqual([]);

    await c.receive(userEntry("100", "et ceci"), assistantEntry("101", "vu"), turnEndEntry("102"));
    expect(c.sent).toHaveLength(2);
    expect(c.running()).toBe(false);
  });

  it("is sent again once per turn it meets, never in a loop", async () => {
    const c = await open(IN_FLIGHT, IN_FLIGHT);
    await c.send(text("et ceci"));
    await c.receive(...wokenTurn, turnEndEntry("12"));
    await c.receive();
    expect(c.sent).toHaveLength(2);
    expect(c.queued()).toEqual(["et ceci"]);
    await c.receive(stepEntry("13", "reprompt", { reason: "runs_ended" }), turnEndEntry("14"));
    expect(c.sent).toHaveLength(3);
    expect(c.queued()).toEqual([]);
  });

  it("goes before what was queued since, and joins it", async () => {
    const c = await open(IN_FLIGHT);
    await c.send(text("un"));
    await c.act(() => void c.page.messageQueue.add("deux"));
    expect(c.queued()).toEqual(["un", "deux"]);
    await c.receive(...wokenTurn, turnEndEntry("12"));
    expect(c.sent[1]!.text).toBe("un\n\ndeux");
  });

  for (const [name, message] of [
    ["its files", { ...text("lis-le"), attachments: [FILE] }],
    ["the agent it launches", text(`${AGENT} résume`)],
    [
      "a connect card's resume",
      resumeMessage({ packageId: "@acme/gmail", name: "Gmail" }, "Connecté, continue."),
    ],
  ] as const) {
    it(`keeps ${name}, and leaves alone`, async () => {
      const c = await open(IN_FLIGHT);
      await c.send(message);
      await c.act(() => void c.page.messageQueue.add("après"));
      await c.receive(...wokenTurn, turnEndEntry("12"));
      expect(c.sent).toHaveLength(2);
      expect(c.sent[1]).toEqual(c.sent[0]!);
      expect(c.queued()).toEqual(["après"]);
      const [first] = c.sent;
      expect([first!.files, first!.agents, first!.metadata]).not.toEqual([[], [], undefined]);

      await c.receive(userEntry("100", "x"), turnEndEntry("102"));
      expect(c.sent[2]!.text).toBe("après");
    });
  }

  it("is held, not sent, once the person stops that turn", async () => {
    const c = await open(IN_FLIGHT);
    await c.send(text("et ceci"));
    await c.act(() => c.page.aui.thread().cancelRun());
    expect(c.stops).toHaveLength(1);
    await c.receive(...wokenTurn, turnEndEntry("12", { finish_reason: "cancelled" }));
    expect(c.running()).toBe(false);
    expect(c.sent).toHaveLength(1);
    expect(c.queued()).toEqual(["et ceci"]);
  });

  it("is a refused send as before for any other reason", async () => {
    const c = await open("chat_turn_scope_changed");
    await c.send(text("et ceci"));
    expect(c.queued()).toEqual([]);
    expect(c.showsRefusal()).toBe(true);
    expect(c.running()).toBe(false);
  });
});

describe("a turn that opens by itself", () => {
  it("runs as soon as the transcript opens it, until its end", async () => {
    const { running, receive } = await open();
    expect(running()).toBe(false);
    await receive(stepEntry("10", "reprompt", { reason: "runs_ended" }));
    expect(running()).toBe(true);
    await receive(assistantEntry("11", "Terminé."), turnEndEntry("12"));
    expect(running()).toBe(false);
  });

  it("runs no more once the server took back the message that opened it", async () => {
    const { running, receive, show } = await open();
    await receive(userEntry("10", "oui"));
    expect(running()).toBe(true);
    await show(ANSWERED);
    expect(running()).toBe(false);
  });
});

const resend = (c: Awaited<ReturnType<typeof open>>) =>
  c.act(() => c.page.path.resend(c.sources().at(-1)!.refused!.localId));

describe("sending a refused message again", () => {
  it("sends it as it was, under the same message", async () => {
    const c = await open("chat_turn_scope_changed");
    await c.send({ ...text("lis-le"), attachments: [FILE] });
    await resend(c);
    expect(c.sent).toHaveLength(2);
    expect(c.sent[1]).toEqual(c.sent[0]!);
    expect(c.showsRefusal()).toBe(false);
    expect(c.userMessages()).toBe(2);
  });

  it("sends nothing when the server had stored it, an older message of the same text aside", async () => {
    const c = await open(LOST, LOST);
    await c.send(text("lance"));
    await resend(c);
    expect(c.sent).toHaveLength(2);
    await c.receive(userEntry("4", "lance"));
    await resend(c);
    expect(c.sent).toHaveLength(2);
    expect(c.showsRefusal()).toBe(false);
    expect(c.running()).toBe(true);
  });

  it("sends a second resume again, which the stored one of the same words is not", async () => {
    const c = await open(undefined, LOST);
    const resume = resumeMessage({ packageId: "@acme/gmail" }, "Connecté, continue.");
    await c.send(resume);
    await c.send(resume);
    expect(c.sent).toHaveLength(2);
    const stored = [
      { type: "text" as const, content: "Connecté, continue." },
      { type: "integration_resumed" as const, packageId: "@acme/gmail" },
    ];
    await c.receive(userEntry("100", stored), turnEndEntry("102"));
    await resend(c);
    expect(c.sent).toHaveLength(3);
  });
});

describe("a refused message", () => {
  const message = { ...text("compare-les"), attachments: [FILE] };
  const WRITTEN = ["compare-les", "contrat.pdf"];
  /** What the box holds of the conversation, opened again on what its page kept. */
  const again = async ({ drafts }: Awaited<ReturnType<typeof open>>, entries = ANSWERED) =>
    (await openAs({ entries, host: { drafts } })).written();

  it.each([
    "quota_exceeded",
    "subscription_blocked",
    "needs_reconnection",
    "model_credential_required",
    "message_too_large",
    "org_deleting",
    "chat_turn_scope_changed",
  ])("goes back to its box when no retry is offered: %s", async (code) => {
    const c = await open(code);
    await c.send(message);
    expect(c.showsRefusal()).toBe(true);
    expect(c.written()).toEqual(WRITTEN);
    expect(c.drafts.get(SESSION).files[0]!.source).toMatchObject({ uri: c.sent[0]!.files[0] });
    await c.leave();
    expect(await again(c)).toEqual(WRITTEN);
  });

  it.each(["chat_capacity", LOST])(
    "stays in the thread with its retry, and in its box once its reader left: « %s »",
    async (code) => {
      const c = await open(code);
      await c.send(message);
      expect([c.showsRefusal(), c.written()]).toEqual([true, [""]]);
      await c.leave();
      expect(await again(c)).toEqual(WRITTEN);
    },
  );

  it.each([IN_FLIGHT, "chat_capacity"])(
    "goes back to its box though its reader left before the refusal: %s",
    async (code) => {
      const answer = Promise.withResolvers<string>();
      const c = await open(answer.promise);
      await c.send(message);
      await c.leave();
      expect(c.written()).toEqual([""]);
      await c.act(() => answer.resolve(code));
      expect(await again(c)).toEqual(WRITTEN);
    },
  );

  it.each(["quota_exceeded", "chat_capacity"])(
    "never joins what was written since: %s",
    async (code) => {
      const c = await open(code);
      await c.act(() => c.drafts.write(SESSION, "et ceci", null));
      await c.send(message);
      expect(c.showsRefusal()).toBe(true);
      expect(c.written()).toEqual(["et ceci"]);
      await c.leave();
      expect(await again(c)).toEqual(["et ceci"]);
    },
  );

  it("is over once its person empties the box, sends another or sends it again", async () => {
    const emptied = await open("quota_exceeded");
    await emptied.send(message);
    await emptied.act(() => emptied.drafts.end(SESSION));
    await emptied.leave();
    expect(await again(emptied)).toEqual([""]);

    const replaced = await open("chat_capacity");
    await replaced.send(message);
    await replaced.send(text("autre"));
    expect(replaced.showsRefusal()).toBe(false);
    await replaced.leave();
    expect(await again(replaced)).toEqual([""]);

    const accepted = await open("chat_capacity");
    await accepted.send(message);
    await resend(accepted);
    await accepted.leave();
    expect(await again(accepted)).toEqual([""]);
  });

  it("is not in the box once the transcript says the server had stored it", async () => {
    const c = await open(LOST);
    await c.send(message);
    await c.leave();
    const parts = [
      { type: "text" as const, content: "compare-les" },
      {
        type: "file" as const,
        uri: "appfile://file_1",
        name: "contrat.pdf",
        mime_type: "application/pdf",
      },
    ];
    expect(await again(c, [userEntry("0", parts), ...ANSWERED])).toEqual(WRITTEN);
    expect(await again(c, [...ANSWERED, userEntry("4", parts)])).toEqual([""]);
  });

  it.each([
    ["quota_exceeded", WRITTEN],
    [LOST, [""]],
  ])(
    "is in the box of a new conversation when it was the first of one never begun: « %s »",
    async (code, meanwhile) => {
      const answer = Promise.withResolvers<string>();
      const c = await openAs({ entries: [], isNew: true }, answer.promise);
      await c.send(message);
      expect(c.page.draftKey).toBe(SESSION);
      await c.act(() => answer.resolve(code));
      expect(c.written()).toEqual(meanwhile);
      await c.leave();
      const next = await openAs({ entries: [], isNew: true, host: { drafts: c.drafts } });
      expect(next.page.draftKey).toBe(NEW_DRAFT_KEY);
      expect(next.written()).toEqual(WRITTEN);
      expect(c.drafts.get(SESSION).text).toBe("");
    },
  );

  it("ends with the organization, on the page or on its way", async () => {
    const answer = Promise.withResolvers<string>();
    for (const c of [await open("chat_capacity"), await open(answer.promise)]) {
      await c.send(message);
      await c.act(() => c.drafts.clear());
      await c.leave();
      await c.act(() => answer.resolve("quota_exceeded"));
      expect(await again(c)).toEqual([""]);
    }
  });
});

describe("the files of a message", () => {
  /** As long as `live` asks before it uploads again, and a little more. */
  const LIFE_MS = 60_050;
  /** An open page that uploads as `upload://1`, `upload://2`…, whose `failing`-th upload is refused. */
  async function page({ failing }: { failing?: number } = {}, ...refusals: string[]) {
    let uploaded = 0;
    const host = testDrafts(async () => {
      if (++uploaded === failing) throw new Error("no network");
      return `upload://${uploaded}`;
    }, LIFE_MS);
    const uri = await host.uploads.stage(new File(["x"], "contrat.pdf"), "spc_me");
    const [part] = FILE.content;
    const attached = { ...FILE, content: [{ ...part!, data: uri }] } as CompleteAttachment;
    const c = await openAs({ entries: ANSWERED, host }, ...refusals);
    return {
      ...c,
      sendFile: () => c.send({ ...text("lis-le"), attachments: [attached] }),
      overdue: () => c.act(() => {}, 60),
    };
  }
  const files = (c: Awaited<ReturnType<typeof page>>) => c.sent.map((send) => send.files);

  it("leave under the address they were uploaded at while it serves", async () => {
    const c = await page();
    await c.sendFile();
    expect(files(c)).toEqual([["upload://1"]]);
  });

  it("are uploaded again once it no longer does, at the send and at each retry", async () => {
    const c = await page({}, "chat_turn_scope_changed");
    await c.overdue();
    await c.sendFile();
    expect(files(c)).toEqual([["upload://2"]]);
    await c.overdue();
    await resend(c);
    expect(files(c)).toEqual([["upload://2"], ["upload://3"]]);
    expect(c.showsRefusal()).toBe(false);
  });

  it("not uploaded again, leave the message in the thread, to be sent by a retry", async () => {
    const c = await page({ failing: 2 });
    await c.overdue();
    await c.sendFile();
    expect(files(c)).toEqual([]);
    expect([c.showsRefusal(), c.running()]).toEqual([true, false]);
    await resend(c);
    expect(files(c)).toEqual([["upload://3"]]);
  });
});

describe("the draft of a new conversation", () => {
  it("becomes the conversation's own as its first message leaves", async () => {
    const c = await openAs({ entries: [], isNew: true });
    expect(c.page.draftKey).toBe(NEW_DRAFT_KEY);
    // Sent by a suggestion, beside what is being written.
    await c.act(() => c.drafts.write(NEW_DRAFT_KEY, "et ceci", null));
    await c.send(text("bonjour"));
    expect(c.page.draftKey).toBe(SESSION);
    expect(c.written()).toEqual(["et ceci"]);
    expect(c.drafts.get(NEW_DRAFT_KEY).text).toBe("");
  });

  it("is that one from the start in a conversation the server holds", async () => {
    const c = await openAs({ entries: [] });
    expect(c.page.draftKey).toBe(SESSION);
  });
});

describe("retrying a failed turn", () => {
  const failed = (id: string) => turnEndEntry(id, { finish_reason: "error" });
  const launch = { type: "agent_launch" as const, name: "run-writer", title: "Rédacteur" };

  it("launches the agent of its message again, never for a turn ended runs started", async () => {
    const c = await open();
    await c.receive(userEntry("4", [{ ...launch, instructions: "" }]), failed("5"));
    const agentOfLast = () => agentOfTurn(c.messages(), c.messages()[c.messages().length - 1]!);
    expect(agentOfLast()).toEqual({ name: "run-writer", title: "Rédacteur" });
    await c.receive(...wokenTurn, failed("12"));
    expect(agentOfLast()).toBeNull();
  });
});
