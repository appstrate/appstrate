// SPDX-License-Identifier: Apache-2.0

/**
 * The chat's transcript, from the browser: a conversation is its entries (`GET …/transcript`) plus a
 * live SSE stream. `mockTranscript` serves fixed entries and an idle stream so a page renders a
 * saved conversation without a model call; `readTranscript` reads the real server's entries.
 */

import type { Page } from "@playwright/test";
import type { ApiClient } from "./api-client.ts";

/** A public transcript entry, as far as the specs read or write one. */
export interface TranscriptEntry {
  id: string;
  turn_id: string;
  kind: "message" | "step";
  role?: "user" | "assistant" | "tool";
  parts?: Array<Record<string, unknown>>;
  type?: string;
  level?: string;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

export const userEntry = (id: number, text: string): TranscriptEntry => ({
  id: String(id),
  turn_id: "trn_1",
  kind: "message",
  role: "user",
  parts: [{ type: "text", content: text }],
});

const assistantEntry = (id: number, parts: Array<Record<string, unknown>>): TranscriptEntry => ({
  id: String(id),
  turn_id: "trn_1",
  kind: "message",
  role: "assistant",
  parts,
});

export const assistantText = (id: number, text: string): TranscriptEntry =>
  assistantEntry(id, [{ type: "text", content: text }]);

export const toolCallEntry = (
  id: number,
  call: { id: string; name: string; arguments: Record<string, unknown> },
): TranscriptEntry => assistantEntry(id, [{ type: "tool_call", ...call }]);

export const toolResultEntry = (
  id: number,
  callId: string,
  response: unknown,
  isError = false,
): TranscriptEntry => ({
  id: String(id),
  turn_id: "trn_1",
  kind: "message",
  role: "tool",
  parts: [{ type: "tool_call_response", id: callId, response, is_error: isError }],
});

/** The step that ends a chat turn. */
export const turnEnd = (id: number, data: Record<string, unknown> = {}): TranscriptEntry => ({
  id: String(id),
  turn_id: "trn_1",
  kind: "step",
  type: "turn_end",
  level: "info",
  data: {
    finish_reason: "stop",
    model_id: "e2e-model",
    model_label: "E2E model",
    step_count: 1,
    tool_step_budget: 29,
    tool_step_budget_reached: false,
    ...data,
  },
});

/** Serves `entries` as the transcript of conversation `sessionId`, and a live stream with nothing new. */
export const mockTranscript = (
  page: Page,
  orgId: string,
  sessionId: string,
  entries: TranscriptEntry[],
) => serveEntries(page, `/api/orgs/${orgId}/chat/sessions/${sessionId}/transcript`, entries);

/** The same, for run `runId`. */
export const mockRunTranscript = (page: Page, runId: string, entries: TranscriptEntry[]) =>
  serveEntries(page, `/api/runs/${runId}/transcript`, entries);

async function serveEntries(page: Page, path: string, entries: TranscriptEntry[]) {
  await page.route(`**${path}*`, (route) => {
    const after = Number(new URL(route.request().url()).searchParams.get("after") ?? 0);
    return route.fulfill({
      json: { object: "list", data: entries.filter((e) => Number(e.id) > after), hasMore: false },
    });
  });
  await page.route("**/api/realtime/transcript*", (route) =>
    route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: "event: ping\ndata: \n\n",
    }),
  );
}

/** Every entry the server holds for `sessionId`, in order. */
export async function readTranscript(
  client: ApiClient,
  orgId: string,
  sessionId: string,
): Promise<TranscriptEntry[]> {
  const entries: TranscriptEntry[] = [];
  let after = "";
  for (;;) {
    const res = await client.get(
      `/orgs/${orgId}/chat/sessions/${sessionId}/transcript${after && `?after=${after}`}`,
    );
    if (!res.ok()) throw new Error(`Transcript read failed: ${res.status()}`);
    const page = (await res.json()) as { data: TranscriptEntry[]; hasMore: boolean };
    entries.push(...page.data);
    const last = page.data.at(-1);
    if (!page.hasMore || !last) return entries;
    after = last.id;
  }
}
