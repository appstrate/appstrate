// SPDX-License-Identifier: Apache-2.0

/** A conversation as the server stores it, or as the open chat holds it, for the tests of its panel. */

import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { createChatThread } from "@appstrate/module-chat/chat-thread";
import {
  publishLiveConversation,
  withdrawLiveConversation,
} from "@appstrate/module-chat/live-conversation";

/** A call of the conversation: its `tool_call` part and, once it answered, its response. */
interface StoredCall {
  call: Record<string, unknown>;
  response?: Record<string, unknown>;
}

/** One message and its reply, written by run `trn_<index>`. */
interface StoredTurn {
  asked?: string;
  calls?: StoredCall[];
  /** Summaries made of the history before it answered. */
  summaries?: number;
  /** Its `turn_end`'s own data. */
  end?: Record<string, unknown>;
}

const step = (type: string, data: Record<string, unknown> = {}) => ({
  kind: "step",
  type,
  level: "info",
  data,
});
const message = (role: string, parts: unknown[]) => ({ kind: "message", role, parts });

/** The transcript of `turns`; `open`: the last one still runs. */
export function entriesOf(turns: StoredTurn[], { open = false }: { open?: boolean } = {}) {
  return turns
    .flatMap(({ asked, calls = [], summaries = 0, end = {} }, i) => {
      const responses = calls.flatMap(({ response }) => (response ? [response] : []));
      return [
        message("user", [{ type: "text", content: asked ?? `question ${i + 1}` }]),
        ...Array.from({ length: summaries }, () => step("compaction")),
        message("assistant", [{ type: "text", content: "ok" }, ...calls.map(({ call }) => call)]),
        ...(responses.length > 0 ? [message("tool", responses)] : []),
        ...(open && i === turns.length - 1
          ? []
          : [step("turn_end", { finish_reason: "stop", ...end })]),
      ].map((entry) => ({ ...entry, turn_id: `trn_${i}` }));
    })
    .map((entry, i) => ({ ...entry, id: String(i + 1) })) as PublicTranscriptEntry[];
}

/** A call answered unless `state` says otherwise. */
export function toolPart(
  id: string,
  {
    state = "answered",
    durationMs,
    spaceId,
    name = "invoke_operation",
    args = { operation_id: id },
    response = { ok: true },
  }: {
    state?: "answered" | "failed" | "unanswered";
    durationMs?: number;
    /** Where it acted. */
    spaceId?: string;
    name?: string;
    args?: Record<string, unknown>;
    response?: unknown;
  } = {},
): StoredCall {
  const call = { type: "tool_call", id, name, arguments: args };
  if (state === "unanswered") return { call };
  return {
    call,
    response: {
      type: "tool_call_response",
      id,
      response: state === "failed" ? "boom" : response,
      is_error: state === "failed",
      ...(durationMs === undefined ? {} : { duration_ms: durationMs }),
      ...(spaceId === undefined ? {} : { acted_space_ids: [spaceId] }),
    },
  };
}

const sessionPath = { params: { path: { id: "chs_1" } } };
export const SESSION_KEY: QueryKey = ["get", "/api/orgs/{orgId}/chat/sessions/{id}", sessionPath];
export const TRANSCRIPT_KEY: QueryKey = [
  "get",
  "/api/orgs/{orgId}/chat/sessions/{id}/transcript",
  sessionPath,
];

/** Seeds the record of conversation `chs_1`, of space `spc_a`. */
export function seedSession(client: QueryClient, over: Record<string, unknown> = {}) {
  client.setQueryData(SESSION_KEY, {
    object: "chat_session",
    id: "chs_1",
    title: "Rapport",
    generating: false,
    active_runs: 0,
    unread: false,
    updatedAt: "2026-11-26T10:00:00.000Z",
    createdAt: "2026-11-26T09:00:00.000Z",
    spaceId: "spc_a",
    restricted: false,
    space_ids: ["spc_a"],
    usage: {},
    cost: null,
    cost_pricing_status: null,
    skills: { discovery: true, pins: [] },
    ...over,
  });
}

/** `client`, holding conversation `chs_1` as the server stores it. */
export function storedConversation(
  client: QueryClient,
  turns: StoredTurn[],
  session: Record<string, unknown> = {},
): QueryClient {
  seedSession(client, session);
  client.setQueryData(TRANSCRIPT_KEY, entriesOf(turns));
  return client;
}

/** Conversation `chs_1` as the open chat holds it, its last turn running, for the time of `body`. */
export function withLiveConversation(turns: StoredTurn[], body: () => void) {
  const thread = createChatThread()({
    entries: entriesOf(turns, { open: true }),
    live: [],
    pending: [],
    running: true,
  });
  publishLiveConversation("chs_1", { messages: thread, whole: true });
  try {
    body();
  } finally {
    withdrawLiveConversation("chs_1");
  }
}
