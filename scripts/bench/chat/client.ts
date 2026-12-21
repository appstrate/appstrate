// SPDX-License-Identifier: Apache-2.0

/**
 * The bench's user: signs up, creates an organization, and sends chat turns
 * exactly as the SPA does — `POST /api/orgs/:orgId/chat` with the new message and
 * the session cookie, answered `202` — then follows the conversation's live
 * transcript (`GET /api/realtime/transcript`) and timestamps what a user would see.
 */

import { realtimeTranscriptUrl } from "@appstrate/core/realtime-url";
import { parseSseFrames, parseSseJsonData } from "@appstrate/core/sse";
import {
  publicTranscriptEntrySchema,
  transcriptDeltaSchema,
  transcriptPartialSchema,
} from "@appstrate/core/transcript";

const now = () => performance.timeOrigin + performance.now();

/** A turn that has not finished by then is recorded as failed rather than hanging the bench. */
const TURN_TIMEOUT_MS = 180_000;

export interface BenchUser {
  cookie: string;
  orgId: string;
  /** The org's slug: the `<org>` segment of its dashboard addresses. */
  orgSlug: string;
  spaceId: string;
}

async function expectOk(res: Response, what: string): Promise<Response> {
  if (!res.ok) throw new Error(`${what} failed ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res;
}

export async function seedUser(origin: string): Promise<BenchUser> {
  const tag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const signUp = await expectOk(
    await fetch(`${origin}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({
        email: `bench-${tag}@bench.test`,
        password: "BenchPassword123!",
        name: `Bench ${tag}`,
      }),
    }),
    "sign-up",
  );
  const cookie = signUp.headers
    .getSetCookie()
    .map((c) => c.split(";")[0]!)
    .filter((pair) => pair.includes("session_token="))
    .join("; ");
  if (!cookie) throw new Error("sign-up returned no session cookie");

  const orgSlug = `bench-${tag}`;
  const org = await expectOk(
    await fetch(`${origin}/api/orgs`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin },
      body: JSON.stringify({ name: `Bench ${tag}`, slug: orgSlug }),
    }),
    "org creation",
  );
  const orgId = ((await org.json()) as { id: string }).id;
  const spaces = await expectOk(
    await fetch(`${origin}/api/spaces`, { headers: { cookie, "x-org-id": orgId } }),
    "space listing",
  );
  const space = ((await spaces.json()) as { data: { id: string; isDefault: boolean }[] }).data.find(
    (s) => s.isDefault,
  );
  if (!space) throw new Error("no default space after org creation");
  return { cookie, orgId, orgSlug, spaceId: space.id };
}

export interface TurnTimings {
  /** Absolute send time, bench clock. */
  sentAt: number;
  /** 0 when no response came back at all. */
  status: number;
  /** All `*Ms` below: ms after `sentAt`, or null when the event never came. */
  /** The `202`: the message is stored and the turn runs. */
  headersMs: number | null;
  firstReasoningMs: number | null;
  firstTextMs: number | null;
  /** First thing a user can see move: reasoning or text. */
  firstVisibleMs: number | null;
  /** The turn's last entry (`turn_end`) arrived. */
  endMs: number | null;
  reasoningChars: number;
  textChars: number;
  toolCalls: number;
  error: string | null;
}

export function newSessionId(): string {
  return `chs_${crypto.randomUUID().replace(/-/g, "")}`;
}

/**
 * Sends one turn and follows the transcript to its `turn_end`; every failure is recorded in
 * `error`, never thrown.
 */
export async function sendTurn(
  origin: string,
  user: BenchUser,
  sessionId: string,
  text: string,
  extraBody: Record<string, unknown>,
): Promise<TurnTimings> {
  const sentAt = now();
  const since = () => now() - sentAt;
  const t: TurnTimings = {
    sentAt,
    status: 0,
    headersMs: null,
    firstReasoningMs: null,
    firstTextMs: null,
    firstVisibleMs: null,
    endMs: null,
    reasoningChars: 0,
    textChars: 0,
    toolCalls: 0,
    error: null,
  };
  const seen = (type: string) => {
    if (type !== "reasoning" && type !== "text") return;
    const at = since();
    if (type === "reasoning") t.firstReasoningMs ??= at;
    else t.firstTextMs ??= at;
    t.firstVisibleMs ??= at;
  };
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(TURN_TIMEOUT_MS)]);
  try {
    const sent = await fetch(`${origin}/api/orgs/${user.orgId}/chat`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: user.cookie,
        origin,
        "x-chat-locale": "fr",
      },
      body: JSON.stringify({
        id: sessionId,
        message: { id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text }] },
        spaceId: user.spaceId,
        ...extraBody,
      }),
      signal,
    });
    t.status = sent.status;
    t.headersMs = since();
    if (!sent.ok) throw new Error(`${sent.status} ${(await sent.text()).slice(0, 300)}`);
    const accepted = (await sent.json()) as { turn_id: string; user_entry_id: string };

    const stream = await expectOk(
      await fetch(
        origin +
          realtimeTranscriptUrl({
            chatSessionId: sessionId,
            orgId: user.orgId,
            after: accepted.user_entry_id,
          }),
        { headers: { cookie: user.cookie }, signal },
      ),
      "transcript stream",
    );
    if (!stream.body) throw new Error("the transcript stream has no body");

    const decoder = new TextDecoder();
    let buffer = "";
    let ended = false;
    for await (const chunk of stream.body) {
      const parsed = parseSseFrames(decoder.decode(chunk, { stream: true }), buffer);
      buffer = parsed.buffer;
      for (const { event, data } of parsed.frames) {
        if (event === "partial") {
          const { parts } = transcriptPartialSchema.parse(parseSseJsonData(data));
          for (const part of parts) if (part.content) seen(part.type);
        } else if (event === "delta") {
          seen(transcriptDeltaSchema.parse(parseSseJsonData(data)).type);
        } else if (event === "entry") {
          const entry = publicTranscriptEntrySchema.parse(parseSseJsonData(data));
          if (entry.turn_id !== accepted.turn_id) continue;
          if (entry.kind === "message" && entry.role === "assistant") {
            for (const part of entry.parts) {
              seen(part.type);
              if (part.type === "tool_call") t.toolCalls++;
              else if (part.type === "text") t.textChars += part.content.length;
              else t.reasoningChars += part.content.length;
            }
          } else if (entry.kind === "step" && entry.type === "turn_end") {
            ended = true;
            if (entry.data?.finish_reason === "error") t.error = "the turn ended in error";
          }
        }
      }
      if (ended) break;
    }
    if (!ended) throw new Error("the transcript stream closed before the turn ended");
  } catch (err) {
    t.error = err instanceof Error ? err.message : String(err);
  } finally {
    // The conversation's stream never ends by itself.
    abort.abort();
  }
  t.endMs = since();
  return t;
}
