// SPDX-License-Identifier: Apache-2.0

/**
 * A chat turn closes with the context its NEXT request carries (`context` of its `turn_end` step):
 * the last settled call's tokens over the window the session ran against, never the turn's summed
 * usage. A compaction is a `compaction` step naming the stored entry it kept history from, and the
 * next turn replays from there.
 *
 * The session is injected (`MessageLoopInput.createSession`) and replays two model
 * calls; the MCP handshake runs for real against an in-process zero-tool server.
 */

import { describe, it, expect } from "bun:test";
import type { TranscriptEntry, TranscriptEntryBody } from "@appstrate/core/transcript";
import { loadPiCodingAgentSdk } from "@appstrate/runner-pi";
import type { ReadAttachment } from "@appstrate/runner-pi/attachment-inputs";
import { createPiOAuthModelBinding } from "@appstrate/runner-pi/model-binding";
import { subscriptionRequests } from "./subscription-requests.ts";
import { runMessageLoop } from "../../../../src/services/chat-messages/loop.ts";
import { inertTurnSpaces } from "./turn-spaces.ts";
import { stubPlatformMcp, type StubPiSession } from "./pi-turn.ts";

const PLATFORM_MCP = stubPlatformMcp([]);

type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number };

interface Replay {
  /** Where Pi summarized: before the first call, or after the last. */
  compacts?: "before" | "after";
  /** The entry Pi kept from, picked off the reconstructed session; default: a live one. */
  keep?: (session: { getBranch(): Array<{ id: string }> }) => string;
  /** Every call fails, so none settles. */
  fails?: boolean;
}

function replaySession(
  usages: Usage[],
  sessionManager: { getBranch(): Array<{ id: string }> },
  { compacts, keep, fails }: Replay,
): StubPiSession {
  const listeners: Array<(event: unknown) => void> = [];
  const listener = (event: unknown) => listeners.forEach((listen) => listen(event));
  return {
    agent: {},
    setActiveToolsByName: () => {},
    subscribe: (cb) => {
      listeners.push(cb);
      return () => {};
    },
    prompt: async () => {
      const compaction = {
        type: "compaction_end",
        reason: "threshold",
        result: {
          summary: "Résumé du fil",
          firstKeptEntryId: keep?.(sessionManager) ?? "entry_live",
          tokensBefore: 150_000,
          estimatedTokensAfter: 40_000,
        },
        aborted: false,
      };
      if (compacts === "before") {
        // No yield: the next call settles before the summary's entry is stored.
        listener(compaction);
      }
      usages.forEach((usage, i) => {
        const message = {
          role: "assistant",
          content: [{ type: "text", text: "réponse" }],
          stopReason: fails ? "error" : i < usages.length - 1 ? "toolUse" : "stop",
          ...(fails ? { errorMessage: "upstream 503" } : {}),
          usage: {
            ...usage,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        };
        listener({ type: "message_start", message });
        listener({ type: "message_end", message });
      });
      if (compacts === "after") listener(compaction);
    },
    abort: async () => {},
    dispose: () => {},
  };
}

type UserEntry = Extract<TranscriptEntry, { kind: "message"; role: "user" }>;
type StepBody = Extract<TranscriptEntryBody, { kind: "step" }>;

const userEntry = (id: string, text: string, fileUri?: string): UserEntry => ({
  id,
  turn_id: "trn_1",
  kind: "message",
  role: "user",
  parts: [
    { type: "text", content: text },
    ...(fileUri ? [{ type: "file" as const, uri: fileUri, mime_type: "image/png" }] : []),
  ],
});

/** Stored positions are numbers as strings: the first two entries are the history below. */
const HISTORY: TranscriptEntry[] = [
  userEntry("1", "première question"),
  {
    id: "2",
    turn_id: "trn_1",
    kind: "message",
    role: "assistant",
    parts: [{ type: "text", content: "première réponse" }],
  },
];

const stepOf = (entries: TranscriptEntryBody[], type: string): StepBody | undefined =>
  entries.find((entry): entry is StepBody => entry.kind === "step" && entry.type === type);
/** The closing step's data. */
const turnEnd = (entries: TranscriptEntryBody[]) => stepOf(entries, "turn_end")?.data;
/** The context tokens the turn stored. */
const storedTokens = (data: Record<string, unknown> | undefined) =>
  (data?.context as { tokens?: number } | undefined)?.tokens;

type SessionManagerOf = Awaited<ReturnType<typeof loadPiCodingAgentSdk>>["SessionManager"];

interface TurnOptions {
  /** The prompt; default: "bonjour", stored right after the history. */
  prompt?: UserEntry;
  /** The model accepts images, read through `readAttachment`. */
  readAttachment?: ReadAttachment;
  /** Receives the reconstructed session handed to Pi. */
  onSession?: (sessionManager: ReturnType<SessionManagerOf["inMemory"]>) => void;
  chatSessionId?: string;
}

/** One turn; `stored` is the history plus the prompt and what the turn recorded, with positions. */
async function turn(
  usages: Usage[],
  contextWindow: number | null,
  replay: Replay = {},
  history: TranscriptEntry[] = [],
  { prompt, readAttachment, onSession, chatSessionId = "chs_context" }: TurnOptions = {},
) {
  const binding = createPiOAuthModelBinding(
    {
      modelId: "claude-sonnet-4-5",
      apiShape: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
      accessToken: "oauth-secret-in-memory",
      credentialId: "cred-test",
      input: readAttachment ? ["text", "image"] : ["text"],
      contextWindow,
      maxTokens: 16_384,
      reasoning: false,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    },
    { pi_provider: "anthropic", pi_dialect: null },
  );
  const promptEntry = prompt ?? userEntry(String(history.length + 1), "bonjour");
  const entries: TranscriptEntryBody[] = [];
  const stored: TranscriptEntry[] = [...history, promptEntry];
  const store = (entry: TranscriptEntryBody): number => {
    entries.push(entry);
    const position = stored.length + 1;
    stored.push({ ...entry, id: String(position) } as TranscriptEntry);
    return position;
  };
  const outcome = await runMessageLoop({
    slot: { release() {} },
    modelBinding: { ...binding, requests: subscriptionRequests(binding.runtimeApiKey) },
    presetId: "preset_context",
    modelLabel: "Context preset",
    orgId: "org_context",
    userId: "user_context",
    chatSessionId,
    runId: "run_context",
    modelName: "context-model",
    history,
    prompt: promptEntry,
    sink: {
      append: async (entry) => store(entry),
      end: async (ending) => {
        store(ending.step);
      },
    },
    system: "You are a helpful assistant.",
    shownSkills: new Set(),
    readsSkills: true,
    generation: {},
    platformMcp: { ...PLATFORM_MCP, headers: {}, organization: inertTurnSpaces() },
    abortSignal: new AbortController().signal,
    ...(readAttachment ? { readAttachment } : {}),
    createSession: async (options) => {
      onSession?.(options!.sessionManager as ReturnType<SessionManagerOf["inMemory"]>);
      return {
        session: replaySession(
          usages,
          options!.sessionManager as unknown as { getBranch(): Array<{ id: string }> },
          replay,
        ),
      };
    },
  });
  return { outcome, entries, stored };
}

const ONE_CALL: Usage[] = [{ input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }];
/** Pi keeps from the second reconstructed message: the history's assistant entry. */
const keepSecond = (session: { getBranch(): Array<{ id: string }> }) => session.getBranch()[1]!.id;

describe("chat turn context", () => {
  it("gives every turn of a conversation the same Pi session id", async () => {
    const ids: string[] = [];
    const record = (chatSessionId: string) =>
      turn(ONE_CALL, 200_000, {}, [], {
        chatSessionId,
        onSession: (manager) => ids.push(manager.getSessionId()),
      });
    await record("chs_a");
    await record("chs_a");
    await record("chs_b");
    expect(ids[0]).toBe(ids[1]!);
    expect(new Set(ids).size).toBe(2);
  });

  it("closes with the last call's context over the model's window", async () => {
    const { entries } = await turn(
      [
        { input: 2_000, output: 500, cacheRead: 30_000, cacheWrite: 0 },
        { input: 1_000, output: 700, cacheRead: 32_500, cacheWrite: 0 },
      ],
      200_000,
    );
    expect(turnEnd(entries)?.context).toEqual({
      tokens: 34_200,
      window: 200_000,
      compact_at: 183_616,
    });
  }, 20_000);

  it("measures against the fallback window the session really ran on", async () => {
    const { entries } = await turn(ONE_CALL, null);
    expect(turnEnd(entries)?.context).toMatchObject({ tokens: 15, window: 128_000 });
  }, 20_000);

  it("records a summary made before the first call or after the last", async () => {
    for (const compacts of ["before", "after"] as const) {
      const { entries } = await turn(ONE_CALL, 200_000, { compacts });
      expect(stepOf(entries, "compaction")?.data).toMatchObject({
        summary: "Résumé du fil",
        tokens_before: 150_000,
        // Pi's kept entry is not on the transcript: the turn's own prompt (position 1).
        kept_from_entry_id: "1",
      });
    }
    const { entries } = await turn(ONE_CALL, 200_000);
    expect(stepOf(entries, "compaction")).toBeUndefined();
  }, 20_000);

  it("stores Pi's post-summary estimate when the summary followed the last call", async () => {
    // Pi summarizes after the turn's last reply: that reply measured the history before it.
    const full = [{ input: 190_000, output: 500, cacheRead: 0, cacheWrite: 0 }];
    const after = await turn(full, 200_000, { compacts: "after", keep: keepSecond }, HISTORY);
    expect(turnEnd(after.entries)?.context).toEqual({
      tokens: 40_000,
      window: 200_000,
      compact_at: 183_616,
    });
    const before = await turn(full, 200_000, { compacts: "before", keep: keepSecond }, HISTORY);
    expect(turnEnd(before.entries)?.context).toMatchObject({ tokens: 190_500 });
  }, 20_000);

  it("names a kept history entry by its stored position", async () => {
    const { entries } = await turn(
      ONE_CALL,
      200_000,
      { compacts: "before", keep: keepSecond },
      HISTORY,
    );
    expect(stepOf(entries, "compaction")?.data.kept_from_entry_id).toBe("2");
  }, 20_000);

  it("keeps the summary of a turn that failed before any call settled", async () => {
    const { outcome, entries } = await turn(
      [{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }],
      200_000,
      { compacts: "before", fails: true },
    );
    expect(outcome.finishReason).toBe("error");
    expect(turnEnd(entries)?.finish_reason).toBe("error");
    expect(stepOf(entries, "compaction")?.data.summary).toBe("Résumé du fil");
    // No call measured anything: the context is Pi's estimate after the summary.
    expect(storedTokens(turnEnd(entries))).toBe(40_000);
  }, 20_000);

  it("replays a turn's summary on the next turn, from where it kept history", async () => {
    const { getLatestCompactionEntry } = await loadPiCodingAgentSdk();
    const history = [userEntry("1", "question résumée", "file://u0.png"), HISTORY[1]!];
    // Turn N: Pi summarizes past its threshold, keeping from the assistant entry `2`.
    const full = [{ input: 190_000, output: 500, cacheRead: 0, cacheWrite: 0 }];
    const first = await turn(full, 200_000, { compacts: "after", keep: keepSecond }, history, {
      prompt: userEntry("3", "bonjour", "file://u1.png"),
    });
    expect(stepOf(first.entries, "compaction")?.data.kept_from_entry_id).toBe("2");

    // Turn N+1: its history carries turn N's entries, the `compaction` step among them.
    const read: string[] = [];
    let sessionManager: Parameters<NonNullable<TurnOptions["onSession"]>>[0] | undefined;
    await turn(ONE_CALL, 200_000, {}, first.stored, {
      prompt: userEntry(String(first.stored.length + 1), "suite"),
      readAttachment: async (uri) => {
        read.push(uri);
        return null;
      },
      onSession: (manager) => (sessionManager = manager),
    });
    const branch = sessionManager!.getBranch();
    expect(branch.map((entry) => entry.type)).toEqual([
      "message",
      "compaction",
      "message",
      "message",
    ]);
    const messages = sessionManager!.buildSessionContext().messages;
    expect(messages[0]).toMatchObject({ role: "compactionSummary", summary: "Résumé du fil" });
    expect(messages.slice(1).map((message) => message.role)).toEqual([
      "assistant",
      "user",
      "assistant",
    ]);
    expect(JSON.stringify(messages)).not.toContain("question résumée");
    // Pi's next summary starts from the latest one on the branch (`prepareCompaction`).
    expect(getLatestCompactionEntry(branch)?.summary).toBe("Résumé du fil");
    // Attachments before the kept history are never read.
    expect(read).toEqual(["file://u1.png"]);
  }, 20_000);
});
