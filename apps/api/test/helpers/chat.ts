// SPDX-License-Identifier: Apache-2.0

/** A conversation as the chat's screen holds it: its messages sent and read over the API. */

import { expect } from "bun:test";
import { eq } from "drizzle-orm";
import { chatSessions } from "@appstrate/db/schema";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { mintSessionId } from "../../../../packages/module-chat/src/session-id.ts";
import { getTestApp } from "./app.ts";
import { orgOnlyHeaders, type TestContext } from "./auth.ts";
import { db } from "./db.ts";
import { registerTestPlatformApp } from "./platform-app.ts";
import type { CompletionAnswer } from "../../../../e2e/helpers/completion-stream.ts";
import { runEnded, scriptProvider } from "./scripted-model.ts";

await registerTestPlatformApp();

/** The body of one request to the scripted provider, as it was sent. */
export interface ModelRequest {
  messages: { role: string; content: unknown; tool_calls?: unknown[] }[];
  tools?: { function: { name: string; description: string; parameters: unknown } }[];
}

/** The text of a message of a model request, its parts joined. */
export function textOf(message: ModelRequest["messages"][number] | undefined): string {
  const { content } = message ?? { content: "" };
  if (typeof content === "string") return content;
  return ((content ?? []) as { text?: string }[]).map((part) => part.text ?? "").join("\n");
}

export const lastUserText = (request: ModelRequest) =>
  textOf(request.messages.findLast(({ role }) => role === "user"));

/** What the platform said to the model before the person's words, in the last user message. */
export const platformTextOf = (request: ModelRequest) =>
  /<appstrate_context>\n([\s\S]*?)\n<\/appstrate_context>/.exec(lastUserText(request))?.[1] ?? "";

export const systemTextOf = (request: ModelRequest) =>
  textOf(request.messages.find(({ role }) => role === "system"));

/** The prompt of a request, in the order a provider reads it: tools, then messages. */
const promptOf = ({ tools, messages }: ModelRequest) => JSON.stringify([tools, messages]);

/** `next` opens with every byte of `previous`, but for the brackets that close it. */
export function expectExtends(next: ModelRequest, previous: ModelRequest) {
  const read = promptOf(previous).slice(0, -2);
  const written = promptOf(next);
  let same = 0;
  while (same < read.length && read[same] === written[same]) same += 1;
  // Where they part, for whoever reads the failure: the whole is tens of thousands of characters.
  const end = Math.min(read.length, same + 200);
  expect(written.slice(same - 200, end)).toBe(read.slice(same - 200, end));
}

type ChatAnswer = CompletionAnswer | Response;

/**
 * Answers the requests of the conversations' messages with `answer`, and keeps them. The requests
 * for a title, which carry no tool, go to `title`. The caller restores the provider.
 */
export function scriptChat(
  answer: (request: ModelRequest, signal: AbortSignal) => ChatAnswer | Promise<ChatAnswer>,
  title: (signal: AbortSignal) => ChatAnswer | Promise<ChatAnswer> = () => "A title",
): { requests: ModelRequest[]; titles: ModelRequest[]; restore: () => void } {
  const requests: ModelRequest[] = [];
  const titles: ModelRequest[] = [];
  const restore = scriptProvider(async (body, signal) => {
    const request = JSON.parse(body) as ModelRequest;
    const asksTitle = !request.tools;
    (asksTitle ? titles : requests).push(request);
    return asksTitle ? title(signal) : answer(request, signal);
  });
  return { requests, titles, restore };
}

export const messageOf = (text: string) => ({
  id: `msg_${crypto.randomUUID()}`,
  role: "user",
  parts: [{ type: "text", text }],
});

export function chatOf(ctx: TestContext, headers: Record<string, string> = {}) {
  // At each call: another file of the process may have reset what the modules grant.
  const app = getTestApp();
  const base = `/api/orgs/${ctx.orgId}/chat`;
  const request = (path: string, method = "GET", body?: unknown) =>
    app.request(`${base}${path}`, {
      method,
      headers: {
        ...orgOnlyHeaders(ctx),
        ...headers,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  /** Sends what `body` holds: a message, an answer, another version of a message. */
  const post = (id: string, body: Record<string, unknown>) => request("", "POST", { id, ...body });
  const send = (id: string, text: string, extra: Record<string, unknown> = {}) =>
    post(id, { message: messageOf(text), ...extra });
  const turnOf = async (response: Response) => {
    expect({ status: response.status, body: await response.clone().text() }).toMatchObject({
      status: 202,
    });
    return ((await response.json()) as { turn_id: string }).turn_id;
  };
  /** The message's run, once the send is accepted. */
  const accepted = async (id: string, text: string, extra: Record<string, unknown> = {}) =>
    turnOf(await send(id, text, extra));
  const row = async (id: string) =>
    (await db.select().from(chatSessions).where(eq(chatSessions.id, id)))[0];
  return {
    newId: mintSessionId,
    request,
    send,
    post,
    accepted,
    row,
    /** The conversation's last message, once it has ended. */
    ended: async (id: string) => runEnded((await row(id))!.headRunId!),
    /** Sends, and waits for the end of the answer. */
    say: async (id: string, text: string, extra: Record<string, unknown> = {}) =>
      runEnded(await accepted(id, text, extra)),
    /** As `say`, of whatever `body` holds. */
    open: async (id: string, body: Record<string, unknown>) =>
      runEnded(await turnOf(await post(id, body))),
    async transcript(id: string): Promise<PublicTranscriptEntry[]> {
      const response = await request(`/sessions/${id}/transcript?limit=200`);
      expect(response.status).toBe(200);
      return ((await response.json()) as { data: PublicTranscriptEntry[] }).data;
    },
    async session(id: string): Promise<Record<string, unknown>> {
      const response = await request(`/sessions/${id}`);
      expect(response.status).toBe(200);
      return (await response.json()) as Record<string, unknown>;
    },
  };
}
