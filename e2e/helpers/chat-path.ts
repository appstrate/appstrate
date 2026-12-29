// SPDX-License-Identifier: Apache-2.0

/**
 * A saved conversation whose messages have several versions, answered here: the sends that edit, try
 * again or answer a question, the switch between versions, and the transcript of the path on screen.
 * No model call: each send is replied to by the text the spec gives.
 */

import type { Page } from "@playwright/test";
import type { ApiClient } from "./api-client.ts";
import {
  assistantText,
  toolCallEntry,
  toolResultEntry,
  turnEnd,
  type TranscriptEntry,
} from "./chat-transcript.ts";

interface Turn {
  id: string;
  /** The message it follows. */
  after: string | null;
  entries: TranscriptEntry[];
}

export interface ChatSend {
  head_turn_id?: string;
  replaces_turn_id?: string;
  message?: { parts: Array<Record<string, unknown>> };
  answer?: { runId: string; answers?: unknown[]; skipped?: true };
}

const inTurn = (id: string, entries: TranscriptEntry[]) =>
  entries.map((entry) => ({ ...entry, turn_id: id }));

const problem = (status: number, code: string, errors?: object[]) => ({
  status,
  contentType: "application/problem+json",
  json: { type: "about:blank", title: code, status, code, errors },
});

/** The assistant's question, as the entry that asks it. */
export const questionEntry = (id: number, questions: unknown[]): TranscriptEntry => ({
  id: String(id),
  turn_id: "trn_1",
  kind: "message",
  role: "assistant",
  parts: [
    {
      type: "tool_call",
      id: `call_${id}`,
      name: "ask_user",
      arguments: { questions },
      question: true,
    },
  ],
});

/** `entries` of a message, with the step that names the question it ended on, if it asks one. */
const withQuestionAsked = (entries: TranscriptEntry[]): TranscriptEntry[] =>
  entries.flatMap((entry) => {
    const call = entry.parts?.find(({ question }) => question);
    if (!call) return entry;
    const data = { entry_id: entry.id, tool_call_id: call.id };
    const { turn_id } = entry;
    const step = { kind: "step", type: "question_asked", level: "info", data } as const;
    return [entry, { id: `${entry.id}.5`, turn_id, ...step }];
  });

/** An agent the assistant launched for the person, whose run `runId` ends on `questions`. */
export function agentQuestionEntries(
  id: number,
  runId: string,
  questions: unknown[],
): TranscriptEntry[] {
  const callId = `call_${id}`;
  const args = { kind: "agent", scope: "@acme", name: "facturier", answer_to: "user" };
  const run = { id: runId, status: "input_required", done: true, question: { questions } };
  return [
    toolCallEntry(id, { id: callId, name: "start_run", arguments: args }),
    toolResultEntry(id + 1, callId, {
      content: [{ type: "text", text: JSON.stringify(run) }],
      shownToUser: true,
    }),
  ];
}

/** A new conversation holding `turns`, one following the other, open on the last. */
export async function stubConversation(
  page: Page,
  client: Pick<ApiClient, "get" | "post">,
  orgId: string,
  turns: TranscriptEntry[][],
) {
  const created = await client.post(`/orgs/${orgId}/chat/sessions`, { title: "Factures" });
  const { id } = (await created.json()) as { id: string };
  const read = await client.get(`/orgs/${orgId}/chat/sessions/${id}`);
  const session = (await read.json()) as object;
  const root = `/api/orgs/${orgId}/chat`;
  const held: Turn[] = turns.map((entries, index) => {
    const turn = `trn_${index + 1}`;
    return {
      id: turn,
      after: index === 0 ? null : `trn_${index}`,
      entries: withQuestionAsked(inTurn(turn, entries)),
    };
  });
  let head = held.at(-1)!.id;
  let nextEntry = 1_000;
  const sends: ChatSend[] = [];
  const switches: { turn_id: string; head_turn_id: string }[] = [];
  /** What the next sends are refused with, in order; `null`: the connection is cut. */
  const refusals: (Parameters<typeof problem> | null)[] = [];
  let reply: TranscriptEntry[] = [assistantText(0, "C'est noté.")];

  const turnOf = (turn: string | null) => held.find((one) => one.id === turn);
  const path = () => {
    const turns: Turn[] = [];
    for (let at = turnOf(head); at; at = turnOf(at.after)) turns.unshift(at);
    return turns;
  };
  const versions = () =>
    path().flatMap((turn) => {
      const turn_ids = held.filter((one) => one.after === turn.after).map((one) => one.id);
      return turn_ids.length > 1 ? [{ turn_id: turn.id, turn_ids }] : [];
    });
  /** What the path holds past `after`; `null` when `after` is not on it. */
  const entriesAfter = (after: string | null) => {
    const entries = path().flatMap((turn) => turn.entries);
    if (after && !entries.some((entry) => entry.id === after)) return null;
    return entries.filter((entry) => Number(entry.id) > Number(after ?? 0));
  };
  const numbered = (entry: TranscriptEntry) => ({ ...entry, id: String(nextEntry++) });
  /** Holds what `sent` opens, answered, as the conversation's last message. */
  const store = (sent: ChatSend) => {
    const turn = `trn_${held.length + 1}`;
    const replaced = turnOf(sent.replaces_turn_id ?? null);
    const opening = sent.message
      ? [userEntryOf(sent.message)]
      : sent.answer
        ? answerEntries(sent.answer, held)
        : replaced!.entries.filter((entry) => entry.role === "user" || entry.role === "tool");
    const entries = inTurn(turn, opening).map(numbered);
    const user_entry_id = entries.at(-1)!.id;
    entries.push(...inTurn(turn, [...reply, turnEnd(0)]).map(numbered));
    const after = replaced ? replaced.after : head;
    held.push({ id: turn, after, entries: withQuestionAsked(entries) });
    head = turn;
    return { turn_id: turn, user_entry_id };
  };

  await page.route(`**${root}/sessions/${id}`, (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    return route.fulfill({ json: { ...session, head_turn_id: head, versions: versions() } });
  });
  await page.route(`**${root}/sessions/${id}/transcript*`, (route) => {
    const data = entriesAfter(new URL(route.request().url()).searchParams.get("after"));
    return route.fulfill(
      data ? { json: { object: "list", data, hasMore: false } } : problem(409, "chat_head_moved"),
    );
  });
  await page.route("**/api/realtime/transcript*", (route) => {
    const entries = entriesAfter(new URL(route.request().url()).searchParams.get("after"));
    const frames = entries?.map((entry) => `event: entry\ndata: ${JSON.stringify(entry)}\n\n`);
    return route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: frames
        ? `event: ping\ndata: \n\n${frames.join("")}`
        : "event: path_changed\ndata: {}\n\n",
    });
  });
  await page.route(`**${root}/sessions/${id}/head`, (route) => {
    const asked = route.request().postDataJSON() as (typeof switches)[number];
    switches.push(asked);
    if (asked.head_turn_id !== head) return route.fulfill(problem(409, "chat_head_moved"));
    head = asked.turn_id;
    // The last message written under that version.
    for (;;) {
      const next = held.filter((one) => one.after === head).at(-1);
      if (!next) break;
      head = next.id;
    }
    return route.fulfill({ json: { head_turn_id: head, versions: versions() } });
  });
  await page.route(`**${root}`, (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const sent = route.request().postDataJSON() as ChatSend;
    sends.push(sent);
    const refusal = refusals.shift();
    if (refusal === null) return route.abort("connectionfailed");
    if (refusal) return route.fulfill(problem(...refusal));
    if (sent.head_turn_id !== head) return route.fulfill(problem(409, "chat_head_moved"));
    return route.fulfill({ status: 202, json: { ...store(sent), uploads: [] } });
  });

  return {
    id,
    sends,
    switches,
    refusals,
    /** What the assistant replies from now on. */
    replies: (...entries: TranscriptEntry[]) => {
      reply = entries;
    },
    /** Another tab sends `sent`. */
    sentElsewhere: (sent: ChatSend) => void store(sent),
    /** Another tab shows the conversation up to `turn`. */
    moveTo: (turn: string) => {
      head = turn;
    },
  };
}

function userEntryOf(message: NonNullable<ChatSend["message"]>): TranscriptEntry {
  return {
    id: "0",
    turn_id: "",
    kind: "message",
    role: "user",
    parts: message.parts.map((part) => {
      if (part.type === "file")
        return { type: "file", uri: part.url, mime_type: part.mediaType, name: part.filename };
      return { type: "text", content: part.text };
    }),
  };
}

/** The questions the agent's run `runId` ended on, off the result of the call that launched it. */
function askedByAgent(turns: readonly Turn[], runId: string): unknown {
  const parts = turns.flatMap(({ entries }) => entries).flatMap((entry) => entry.parts ?? []);
  for (const { response } of parts) {
    const text = (response as { content?: { text: string }[] } | undefined)?.content?.[0]?.text;
    if (text?.includes(`"id":"${runId}"`)) return JSON.parse(text).question.questions;
  }
}

/** What opens a message that answers the question of `runId`: one of `turns`, else an agent's run. */
function answerEntries(
  { runId, ...reply }: NonNullable<ChatSend["answer"]>,
  turns: readonly Turn[],
): TranscriptEntry[] {
  const asking = turns.find(({ id }) => id === runId);
  if (!asking) {
    const questions = askedByAgent(turns, runId);
    const part = { type: "agent_answer", runId, agent: "facturier", questions, reply };
    return [{ id: "0", turn_id: "", kind: "message", role: "user", parts: [part] }];
  }
  const id = asking.entries.flatMap(({ parts = [] }) => parts).find(({ question }) => question)?.id;
  const response = { content: [], ...reply };
  const answer: TranscriptEntry = {
    id: "0",
    turn_id: "",
    kind: "message",
    role: "tool",
    parts: [{ type: "tool_call_response", id, name: "ask_user", response, is_error: false }],
  };
  const step: TranscriptEntry = {
    id: "0",
    turn_id: "",
    kind: "step",
    type: "reprompt",
    level: "info",
    data: { reason: "question_answered", text: "" },
  };
  return [answer, step];
}
