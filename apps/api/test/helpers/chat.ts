// SPDX-License-Identifier: Apache-2.0

/** A conversation as the chat's screen holds it: its messages sent and read over the API. */

import { afterEach, beforeEach, expect, spyOn, type Mock } from "bun:test";
import { eq } from "drizzle-orm";
import { chatSessions } from "@appstrate/db/schema";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { RunNotice } from "@appstrate/shared-types/chat/run-notice";
import { mintSessionId } from "../../../../packages/module-chat/src/session-id.ts";
import type { StartedMessage } from "../../src/services/chat-messages/launch.ts";
import * as wakes from "../../src/services/chat-messages/wake.ts";
import { getTestApp } from "./app.ts";
import { assistantOf } from "./assistant.ts";
import { createTestContext, orgOnlyHeaders, type TestContext } from "./auth.ts";
import { db, truncateAll } from "./db.ts";
import { registerTestPlatformApp } from "./platform-app.ts";
import { installRuntimeBoundSystemPackages } from "./runtime-bound-system-packages.ts";
import type { CompletionAnswer } from "../../../../e2e/helpers/completion-stream.ts";
import { hang, runEnded, scriptProvider, seedScriptedModel } from "./scripted-model.ts";
import { seedUpload } from "./seed.ts";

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

/** The words of a message of a model request, less what the platform said before them. */
export const wordsOf = (message: ModelRequest["messages"][number]) =>
  textOf(message).replace(/^[\s\S]*<\/appstrate_context>\s*/, "");

export const toolNames = (request: ModelRequest) =>
  (request.tools ?? []).map((tool) => tool.function.name);

/** The notices of ended runs among `entries`. */
export const noticesOf = (entries: readonly PublicTranscriptEntry[]) =>
  entries.flatMap((entry) =>
    entry.kind === "step" && entry.data.run_notice ? [entry.data.run_notice as RunNotice] : [],
  );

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

/** What follows each message sent: its look for what the conversation is owed. */
let followUps: Mock<typeof wakes.messageEnded> | undefined;

/**
 * The end of the message `runId`, and of its look for what the conversation is owed: that look finds
 * nothing of what the test stores next.
 */
async function messageSettled(runId: string) {
  const run = await runEnded(runId);
  if (!followUps) throw new Error("useChatScript() comes first in the describe that sends");
  const { calls, results } = followUps.mock;
  const sent = calls.findIndex(([, started]) => (started as StartedMessage).runId === runId);
  await results[sent]!.value;
  return run;
}

/** Undoes what {@link emptyBase} installed. */
let uninstallPackages = () => {};

/**
 * Scripts the model of the conversations' messages, for the tests of the calling `describe`: the
 * provider, the system packages of {@link emptyBase} and `messageEnded`, which `say` and `open` wait
 * for, are put back after each.
 */
export function useChatScript() {
  let restore = () => {};
  const putBack = () => {
    restore();
    restore = () => {};
  };
  beforeEach(() => {
    followUps = spyOn(wakes, "messageEnded");
  });
  afterEach(() => {
    putBack();
    followUps?.mockRestore();
    followUps = undefined;
    uninstallPackages();
    uninstallPackages = () => {};
  });
  /**
   * Answers the requests of the messages with `answer`, in place of the script before, and keeps
   * them. The requests for a title, which carry no tool, go to `title`.
   */
  function script(
    answer: (request: ModelRequest, signal: AbortSignal) => ChatAnswer | Promise<ChatAnswer>,
    title: (signal: AbortSignal) => ChatAnswer | Promise<ChatAnswer> = () => "A title",
  ) {
    putBack();
    const requests: ModelRequest[] = [];
    const titles: ModelRequest[] = [];
    restore = scriptProvider(async (body, signal) => {
      const request = JSON.parse(body) as ModelRequest;
      const asksTitle = !request.tools;
      (asksTitle ? titles : requests).push(request);
      return asksTitle ? title(signal) : answer(request, signal);
    });
    return { requests, titles };
  }
  /** Answers `answer`, the requests that `when` tells held until `open()` or a stop. */
  script.held = (answer = "Bien.", when: (request: ModelRequest) => boolean = () => true) => {
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const scripted = script(async (request, signal) => {
      if (when(request)) {
        entered.resolve();
        await Promise.race([gate.promise, hang(signal)]);
      }
      return answer;
    });
    return { ...scripted, entered: entered.promise, open: () => gate.resolve() };
  };
  return script;
}

/** An empty base but for the platform's integration, which a message's tools come from. */
export async function emptyBase(): Promise<void> {
  await truncateAll();
  uninstallPackages = await installRuntimeBoundSystemPackages();
}

/** An empty base but for a person, their assistant, a scripted model and an id to converse under. */
export async function seedChat() {
  await emptyBase();
  const ctx = await createTestContext();
  await assistantOf(ctx);
  const modelId = await seedScriptedModel(ctx.orgId);
  const chat = chatOf(ctx);
  return { ctx, chat, id: chat.newId(), modelId };
}

export const messageOf = (text: string) => ({
  id: `msg_${crypto.randomUUID()}`,
  role: "user",
  parts: [{ type: "text", text }],
});

/** A message carrying `file`, and the upload it names, in the space that takes a person's. */
export async function fileMessage(
  ctx: TestContext,
  words: string,
  file: Parameters<typeof seedUpload>[1],
) {
  const { scope } = await assistantOf(ctx);
  const url = await seedUpload({ ...ctx, defaultSpaceId: scope.spaceId }, file);
  const { name: filename, mime: mediaType = "text/plain" } = file;
  const message = messageOf(words);
  const parts = [...message.parts, { type: "file", url, mediaType, filename }];
  return { uri: url, message: { ...message, parts } };
}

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
    /** Sends, and waits for the end of the answer and of what follows it. */
    say: async (id: string, text: string, extra: Record<string, unknown> = {}) =>
      messageSettled(await accepted(id, text, extra)),
    /** As `say`, of whatever `body` holds. */
    open: async (id: string, body: Record<string, unknown>) =>
      messageSettled(await turnOf(await post(id, body))),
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
