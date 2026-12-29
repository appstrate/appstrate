// SPDX-License-Identifier: Apache-2.0

/**
 * What a transcript draws, line by line: pure, no React. {@link transcriptItems} turns the stored
 * entries and the messages in progress into items (a message's text, a reasoning, a tool call with
 * its response, a step); {@link transcriptBlocks} makes them the blocks of a thread, by the one rule
 * the chat and the run Journal share:
 *
 * - reasoning and tool calls that follow one another are one activity ({@link ActivityBlock}),
 *   which a text, a user message or a step ends;
 * - the calls a message in progress holds are one line counting them ({@link PreparingCallsItem}):
 *   none runs before its message is whole, and only then is each known by its name;
 * - the calls of one assistant message that launched runs are one block ({@link RunsBlock}), where
 *   the first stands: runs launched together, never a step of an activity;
 * - a step of level info or debug is the run's own record, and no line; a warning, an error, and
 *   what the agent did itself (its words, a file it published, its output) are a line each;
 * - per-turn token counts are not items: the `turn_end` step closing a chat turn is the chat's
 *   footer, never a line;
 * - a `run_launched` step gives the call that launched the run its run, and a step telling runs ended
 *   gives that call how its run ended. It is a line, that run's, only once its transcript settled
 *   with no call that can carry the run;
 * - a call that wrote a step of its own is no line, the step says it: the platform's `log` (its
 *   words), `publish_file` (the file's name), `output`. One that failed wrote none, and is drawn;
 * - a call of an external tool (one the caller of the run executes, not the platform) is a block of
 *   its own, never a step of an activity; so is the result of one that opened the run
 *   ({@link ClientResultItem}): what this run was given, never a call it made;
 * - a question the agent asks is a block of its own too, and the step opening the run its answer
 *   starts is no line: the answer says it. Of a run that is over, the one asked is the call its
 *   `question_asked` step names, no line either; any other was never asked, and is nothing.
 *
 * A run's Trace draws the items themselves, each a block of its own.
 */

import { platformToolName } from "@appstrate/core/integration";
import type { PresentationSubject, ToolPresentation } from "@appstrate/core/mcp-presentation";
import {
  ASK_USER_TOOL_NAME,
  questionOutcome,
  type QuestionOutcome,
} from "@appstrate/core/question";
import {
  PROPOSAL_ANSWERED_REASON,
  QUESTION_ANSWERED_REASON,
  questionAsked,
  RUNS_ENDED_REASON,
  runLaunchedStepDataSchema,
  type PublicTranscriptEntry,
  type RunLaunchedStepData,
} from "@appstrate/core/transcript";
import { MODEL_ERROR_CATEGORIES } from "@appstrate/core/model-error";
import type { TerminalRunStatus } from "@appstrate/core/run-status";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import type { LiveTranscriptMessage } from "./transcript-state.ts";
import {
  extractErrorMessage,
  outcomePayloadOf,
  toolOutputOf,
  toolResultFailed,
} from "./tool-result.ts";
import {
  presentationSubject,
  showCall,
  type ToolCallPart,
  type ToolResponsePart,
} from "./tool-presentation.ts";
import { reasoningSaysMore, reasoningTitle } from "./reasoning-title.ts";
import {
  isRunCall,
  isRunLaunchCall,
  isTerminalRunStatus,
  namedRunId,
  runCallLabel,
  runCallOf,
} from "./run-call.ts";
import type { TranscriptTranslate } from "./transcript-text.ts";

type MessageEntry = Extract<PublicTranscriptEntry, { kind: "message" }>;
export type UserPart = Extract<MessageEntry, { role: "user" }>["parts"][number];
export type StepEntry = Extract<PublicTranscriptEntry, { kind: "step" }>;

/** What an assistant's message holds. */
interface OfMessage {
  /** The key its message streamed under: what is drawn of it is the same once it is stored. */
  message?: string | undefined;
  /** How many texts of its message come before it. */
  texts?: number;
}

/**
 * A text the model wrote, a run of consecutive text parts; or what the run was given to read, drawn
 * as one line (`instructions-block.tsx`).
 */
export interface MessageItem extends OfMessage {
  kind: "message";
  id: string;
  /** The stored entry; `null` while the model writes it. */
  entryId: string | null;
  role: "system" | "user" | "assistant";
  parts: readonly UserPart[];
  live: boolean;
  /** The person's assistant received it, in a conversation: named so, not as an agent. */
  toAssistant?: true;
}

export interface ReasoningItem extends OfMessage {
  kind: "reasoning";
  id: string;
  entryId: string | null;
  content: string;
  /** The provider withheld it. */
  redacted: boolean;
  live: boolean;
}

/**
 * `interrupted`: no response came and none will (its transcript stopped growing). `handed_over`:
 * the external tool's caller executes it, or the person answers it, and that opens the next run.
 */
export type ToolCallState = "running" | "success" | "error" | "interrupted" | "handed_over";

/** The id of what part `index` of entry `entryId` holds. */
const partItemId = (entryId: string, index: number): string => `${entryId}:${index}`;

export interface ToolCallItem extends OfMessage {
  kind: "tool";
  /** Its place in the transcript ({@link partItemId}). */
  id: string;
  entryId: string;
  /** The tool message holding its response. */
  responseEntryId: string | null;
  /** The provider's id, which another call may bear too. */
  callId: string;
  name: string;
  arguments: unknown;
  /** Its response's, else its call's. */
  presentation?: ToolPresentation;
  /** The server stamped it a lookup when it was made. */
  lookup: boolean;
  /** The tool is external: the run's caller executes it. */
  client?: true;
  /** The agent asks the person. */
  question?: true;
  response?: ToolResponsePart;
  /** The run the call launched, as the platform recorded it at launch (a `run_launched` step). */
  launched?: RunLaunchedStepData;
  /** How that run ended, when a later step told the model ({@link endedRuns}). */
  runEnded?: TerminalRunStatus;
  state: ToolCallState;
}

/** The result of an external tool the run before called. */
export interface ClientResultItem {
  kind: "client_result";
  id: string;
  entryId: string;
  callId: string;
  /** The tool's name. */
  name: string;
  /** What the person answered to the question the run before asked: no external tool's result. */
  answer?: QuestionOutcome;
  response: ToolResponsePart;
}

/** The calls the model is writing in one message: none has started. */
export interface PreparingCallsItem extends OfMessage {
  kind: "preparing";
  id: string;
  entryId: null;
  count: number;
}

export interface StepItem {
  kind: "step";
  id: string;
  entryId: string;
  step: StepEntry;
}

export type TranscriptItem =
  MessageItem | ReasoningItem | ToolCallItem | ClientResultItem | PreparingCallsItem | StepItem;

export type ActivityItem = ReasoningItem | ToolCallItem | PreparingCallsItem;

/** The model still writes it: once stored, it is an item of another id. */
export const isUnwritten = (item: TranscriptItem): boolean =>
  item.kind === "preparing" || ("live" in item && item.live);

/** Reasoning and tool calls between two texts. */
export interface ActivityBlock {
  kind: "activity";
  id: string;
  items: ActivityItem[];
}

/** The runs one assistant message launched, one or several (`runs-together.tsx`). */
export interface RunsBlock {
  kind: "runs";
  /** Its first run's. */
  id: string;
  items: ToolCallItem[];
}

export type TranscriptBlock = TranscriptItem | ActivityBlock | RunsBlock;

/**
 * Whether a stored response says its call failed, read once per stored part: the items are rebuilt
 * on every live piece, and reading a response unwraps (parses) its JSON.
 */
const responseFailed = new WeakMap<ToolResponsePart, boolean>();

/** Where the transcript a call is in stands. */
interface TranscriptProgress {
  /** It still grows: a call without its response is still running. */
  running: boolean;
  /** Its run's end hands over the external calls it left unanswered (`handsOverCalls`, `run-call.ts`). */
  handsOver?: boolean;
  /** Its run is over, its last entries still to be read: they may say which question was asked. */
  unread?: boolean;
}

function callState(
  call: Pick<ToolCallItem, "client" | "question">,
  /** Whether its run ended on the question it asks; `undefined`: nothing tells yet. */
  asked: boolean | undefined,
  response: ToolResponsePart | undefined,
  { running, handsOver, unread }: TranscriptProgress,
): ToolCallState {
  if (!response) {
    if (call.question) {
      if (asked) return running ? "running" : "handed_over";
      return asked === undefined && (running || unread) ? "running" : "interrupted";
    }
    if (running) return "running";
    return call.client && handsOver ? "handed_over" : "interrupted";
  }
  if (response.is_error) return "error";
  let failed = responseFailed.get(response);
  if (failed === undefined) {
    failed = toolResultFailed(response.response);
    responseFailed.set(response, failed);
  }
  return failed ? "error" : "success";
}

const LOG_CALL = platformToolName("log");
const QUESTION_CALL = platformToolName(ASK_USER_TOOL_NAME);

/** The runner's own tools whose success writes a step, by the step's type. */
const RUNNER_CALL_STEPS: ReadonlyMap<string, string> = new Map([
  ["publish_file", "file_published"],
  ["output", "output"],
]);

const AGENT_STEPS: ReadonlySet<string> = new Set(["log", ...RUNNER_CALL_STEPS.values()]);

/**
 * A call the step it wrote stands for. A `log` call from its start on: it was never announced, so
 * drawn, it would flash.
 */
function saidByItsStep(item: TranscriptItem): boolean {
  if (item.kind !== "tool" || item.client) return false;
  if (item.name === LOG_CALL) return item.state === "running" || item.state === "success";
  return RUNNER_CALL_STEPS.has(item.name) && item.state === "success";
}

/**
 * The runs a step told the model ended (`{ id, packageId, name, status }` each), the same in a run
 * (`child_run_ended`) and in a conversation (the `reprompt` that opened a turn for them);
 * `undefined` for any other step.
 */
function endedRuns(step: StepEntry): Record<string, unknown>[] | undefined {
  const data = asRecordOrNull(step.data);
  const tells =
    step.type === "child_run_ended" ||
    (step.type === "reprompt" && data?.reason === RUNS_ENDED_REASON);
  if (!tells) return undefined;
  return Array.isArray(data?.runs)
    ? data.runs.flatMap((run) => {
        const record = asRecordOrNull(run);
        return record ? [record] : [];
      })
    : [];
}

/** Whether `step` opens the message that a person's answer to a question starts. */
function opensOnAnswer(step: StepEntry): boolean {
  return step.type === "reprompt" && asRecordOrNull(step.data)?.reason === QUESTION_ANSWERED_REASON;
}

/** A call, or a response whose call the transcript does not hold. */
interface HeldCall {
  /** By its tool's name, whichever server gives it; a response alone may have. */
  launches: boolean;
  at: number;
  /**
   * Between which entries a launch may be its own, even before its message, for the record may be
   * stored first: after the last call of its id, or the last that launches nothing when it launches,
   * or the end of that last call for a response alone; until its answer, or the next message bearing
   * its id. The question asked awaits no answer here.
   */
  from: number;
  until: number;
  answered?: { part: ToolResponsePart; entryId: string };
  launched?: RunLaunchedStepData;
}

const namedRun = ({ answered }: HeldCall) => answered && namedRunId(answered.part.response);

const mayHold = (call: HeldCall, at: number) =>
  !namedRun(call) && call.from < at && at < call.until;

/**
 * What tells the call that launched `runId`, recorded at entry `at`, the surest first. A call that
 * only reads that run names it too: one whose name launches comes before.
 */
const LAUNCHED: readonly ((call: HeldCall, runId: string, at: number) => boolean)[] = [
  (call, runId) => call.launches && namedRun(call) === runId,
  (call, _, at) => call.launches && mayHold(call, at),
  (call, runId) => namedRun(call) === runId,
  (call, _, at) => call.at < at && mayHold(call, at),
  (call, _, at) => mayHold(call, at),
];

/** The items of a transcript, in order: the stored entries, then the messages in progress. */
export function transcriptItems(
  entries: readonly PublicTranscriptEntry[],
  live: readonly LiveTranscriptMessage[],
  progress: TranscriptProgress,
): TranscriptItem[] {
  const question = questionAsked(entries);
  // The loop goes on from a question it refused, never from the one it asks: without the step, only
  // the last message may hold it.
  let mayAsk: string | undefined;
  if (live.length === 0) {
    for (const entry of entries) {
      if (entry.kind === "message" && entry.role === "assistant") mayAsk = entry.id;
    }
  }
  const isAsked = (call: Pick<ToolCallPart, "id" | "question">, entryId: string) => {
    if (!call.question) return false;
    if (question) return entryId === question.entryId && call.id === question.callId;
    return entryId === mayAsk ? undefined : false;
  };
  const held = new Map<string, HeldCall>();
  /** By call id: a provider may give several calls one. */
  const bearers = new Map<string, HeldCall[]>();
  const hold = (callId: string, itemId: string, call: HeldCall) => {
    held.set(itemId, call);
    const calls = bearers.get(callId);
    if (calls) calls.push(call);
    else bearers.set(callId, [call]);
  };
  let launches: { data: RunLaunchedStepData; at: number }[] = [];
  const ends = new Map<unknown, TerminalRunStatus>();
  entries.forEach((entry, at) => {
    if (entry.kind === "step") {
      const launch =
        entry.type === "run_launched" ? runLaunchedStepDataSchema.safeParse(entry.data) : null;
      if (launch?.success) launches.push({ data: launch.data, at });
      for (const { id, status } of endedRuns(entry) ?? []) {
        if (typeof status === "string" && isTerminalRunStatus(status)) ends.set(id, status);
      }
    } else if (entry.role === "tool") {
      entry.parts.forEach((part, index) => {
        // A named one answers a call of the run before.
        if (part.name !== undefined) return;
        const answer = { answered: { part, entryId: entry.id }, until: at };
        const before = bearers.get(part.id) ?? [];
        const call = before.find(({ until }) => until === Infinity);
        const from = Math.max(-1, ...before.map(({ until }) => until));
        if (call) Object.assign(call, answer);
        else hold(part.id, partItemId(entry.id, index), { launches: true, at, from, ...answer });
      });
    } else if (entry.role === "assistant") {
      entry.parts.forEach((part, index) => {
        if (part.type !== "tool_call") return;
        const launches = isRunLaunchCall(part.name.split("__").pop()!, part.arguments);
        let from = -1;
        for (const call of bearers.get(part.id) ?? []) {
          if (call.at === at) continue;
          call.until = Math.min(call.until, at);
          if (!launches || !call.launches) from = call.at;
        }
        const until = isAsked(part, entry.id) ? at : Infinity;
        hold(part.id, partItemId(entry.id, index), { launches, at, from, until });
      });
    }
  });
  for (const isIts of LAUNCHED) {
    launches = launches.filter(({ data, at }) => {
      const call = bearers
        .get(data.tool_call_id)
        ?.find((held) => !held.launched && isIts(held, data.runId, at));
      if (call) call.launched = data;
      return !call;
    });
  }
  // While it runs, the call of a launch may only be stored after it.
  if (!progress.running) {
    for (const { data, at } of launches) {
      const alone = { launches: true, at, from: at, until: at, launched: data };
      held.set(partItemId(entries[at]!.id, 0), alone);
    }
  }

  const items: TranscriptItem[] = [];
  const toolItem = (
    call: Pick<
      ToolCallPart,
      "id" | "name" | "arguments" | "presentation" | "lookup" | "client" | "question"
    >,
    entryId: string,
    index: number,
  ): ToolCallItem => {
    const id = partItemId(entryId, index);
    const { answered, launched } = held.get(id) ?? {};
    const runEnded = launched && ends.get(launched.runId);
    const presentation = answered?.part.presentation ?? call.presentation;
    return {
      kind: "tool",
      id,
      entryId,
      responseEntryId: answered?.entryId ?? null,
      callId: call.id,
      name: call.name,
      arguments: call.arguments,
      ...(presentation ? { presentation } : {}),
      lookup: call.lookup === true,
      ...(call.client ? { client: true } : {}),
      ...(call.question ? { question: true } : {}),
      ...(answered ? { response: answered.part } : {}),
      ...(launched ? { launched } : {}),
      ...(runEnded ? { runEnded } : {}),
      state: callState(call, isAsked(call, entryId), answered?.part, progress),
    };
  };

  for (const entry of entries) {
    if (entry.kind === "step") {
      const alone = held.get(partItemId(entry.id, 0))?.launched;
      if (alone) {
        // No call carries the run: which tool launched it is unknown.
        const lost = { id: alone.tool_call_id, name: "start_run", arguments: undefined };
        items.push({ ...toolItem(lost, entry.id, 0), state: "success" });
      } else if (
        entry.type !== "turn_end" &&
        entry.type !== "run_launched" &&
        entry.type !== "question_asked" &&
        !opensOnAnswer(entry)
      ) {
        items.push({ kind: "step", id: entry.id, entryId: entry.id, step: entry });
      }
      continue;
    }
    switch (entry.role) {
      case "system":
      case "user": {
        const item: MessageItem = {
          kind: "message",
          id: entry.id,
          entryId: entry.id,
          role: entry.role,
          parts: entry.parts,
          live: false,
        };
        // The results that open a run are stored as it is created, before its instructions: the
        // instructions are read first.
        let results = items.length;
        while (items[results - 1]?.kind === "client_result") results -= 1;
        if (item.role === "system") items.splice(results, 0, item);
        else items.push(item);
        break;
      }
      case "assistant": {
        let text: { item: MessageItem; parts: UserPart[] } | null = null;
        let texts = 0;
        entry.parts.forEach((part, index) => {
          if (part.type !== "text") text = null;
          switch (part.type) {
            case "text": {
              if (!part.content) return;
              if (text) {
                text.parts.push(part);
                return;
              }
              const parts: UserPart[] = [part];
              const item: MessageItem = {
                kind: "message",
                id: partItemId(entry.id, index),
                entryId: entry.id,
                message: entry.message,
                texts,
                role: "assistant",
                parts,
                live: false,
              };
              text = { item, parts };
              texts += 1;
              items.push(item);
              return;
            }
            case "reasoning":
              if (!part.content && !part.redacted) return;
              items.push({
                kind: "reasoning",
                id: partItemId(entry.id, index),
                entryId: entry.id,
                message: entry.message,
                texts,
                content: part.content,
                redacted: part.redacted === true,
                live: false,
              });
              return;
            case "tool_call": {
              const item = toolItem(part, entry.id, index);
              // An error or a stop cut its message short: the call was never made, nothing will
              // answer it.
              const ended = entry.finish_reason;
              const cut = (ended === "error" || ended === "cancelled") && !item.response;
              items.push({
                ...item,
                message: entry.message,
                texts,
                ...(cut ? { state: "interrupted" } : {}),
              });
              return;
            }
          }
        });
        break;
      }
      case "tool":
        // A response is drawn with its call; one whose call is not held stands alone.
        entry.parts.forEach((part, index) => {
          if (part.name !== undefined) {
            const answer = questionOutcome(part.response);
            items.push({
              kind: "client_result",
              id: partItemId(entry.id, index),
              entryId: entry.id,
              callId: part.id,
              name: part.name,
              ...(answer ? { answer } : {}),
              response: part,
            });
          } else if (held.has(partItemId(entry.id, index))) {
            const unheld = { id: part.id, name: part.id, arguments: undefined };
            items.push(toolItem(unheld, entry.id, index));
          }
        });
        break;
    }
  }

  for (const message of live) {
    let preparing: PreparingCallsItem | undefined;
    let texts = 0;
    let inText = false;
    for (const part of [...message.parts].sort((a, b) => a.index - b.index)) {
      const id = `live:${message.message}:${part.index}`;
      switch (part.type) {
        case "text":
          if (!part.content) continue;
          items.push({
            kind: "message",
            id,
            entryId: null,
            // Several in a row are one text once stored: the first's.
            ...(!inText && { message: message.message, texts }),
            role: "assistant",
            parts: [{ type: "text", content: part.content }],
            live: true,
          });
          if (!inText) texts += 1;
          break;
        case "reasoning":
          items.push({
            kind: "reasoning",
            id,
            entryId: null,
            message: message.message,
            texts,
            content: part.content,
            redacted: false,
            live: true,
          });
          break;
        case "tool_call": {
          // Never counted: a `log` call, which its step says, and a question, which is its card.
          if (part.name === LOG_CALL || part.name === QUESTION_CALL) break;
          preparing ??= {
            kind: "preparing",
            id,
            entryId: null,
            message: message.message,
            texts,
            count: 0,
          };
          preparing.count += 1;
          break;
        }
      }
      inText = part.type === "text";
    }
    // Last, whatever the message says between its calls: it is what the model is on.
    if (preparing) items.push(preparing);
  }
  return items;
}

/**
 * What a run nested in a transcript draws of its own (`nested-run.tsx`): what the chat draws of its
 * turn, so all but the run's system instructions and user-role messages (its prompt, its
 * instruction), which are its page's.
 */
export function nestedRunItems(
  entries: readonly PublicTranscriptEntry[],
  live: readonly LiveTranscriptMessage[],
  progress: TranscriptProgress,
): TranscriptItem[] {
  return transcriptItems(entries, live, progress).filter(
    (item) => item.kind !== "message" || item.role === "assistant",
  );
}

/**
 * What the agent told its user through its `log` tool, the one producer of a `log` step: its words,
 * drawn as its text is (`LogBlock`), where the other steps are the run's own record.
 */
export function isAgentLog(item: TranscriptItem): boolean {
  return item.kind === "step" && item.step.type === "log";
}

/** A step that neither warns, fails nor is the agent's own act. */
function isRoutineStep(item: TranscriptItem): boolean {
  return (
    item.kind === "step" &&
    !AGENT_STEPS.has(item.step.type) &&
    (item.step.level === "info" || item.step.level === "debug")
  );
}

/**
 * A question refused (its own message answers it: a person's answer opens the next one), cut, or of a
 * run that did not end on it.
 */
function neverAsked(item: TranscriptItem): boolean {
  return (
    item.kind === "tool" && !!item.question && (!!item.response || item.state === "interrupted")
  );
}

/** What a thread draws of `items` (the module's rule). */
export function transcriptBlocks(items: readonly TranscriptItem[]): TranscriptBlock[] {
  const blocks: TranscriptBlock[] = [];
  const runsByEntry = new Map<string, RunsBlock>();
  /** The activity in hand; what is not drawn counts too: it was, or will be. */
  let activity: string | null = null;
  /** How many start after each text of each message. */
  const started = new Map<string, number>();
  for (const item of items) {
    if (isRoutineStep(item)) continue;
    const run = item.kind === "tool" && isRunCall(item);
    const ofActivity =
      item.kind === "reasoning" ||
      item.kind === "preparing" ||
      (item.kind === "tool" && !item.client && !item.question && !run);
    if (!ofActivity) {
      activity = null;
    } else if (activity === null) {
      const after = `activity:${item.message ?? item.entryId}:${item.texts ?? 0}`;
      const nth = started.get(after) ?? 0;
      started.set(after, nth + 1);
      activity = `${after}:${nth}`;
    }
    if (saidByItsStep(item) || neverAsked(item)) continue;
    const last = blocks[blocks.length - 1];
    if (item.kind === "tool" && run) {
      const together = runsByEntry.get(item.entryId);
      if (together) {
        together.items.push(item);
      } else {
        const block: RunsBlock = { kind: "runs", id: item.id, items: [item] };
        runsByEntry.set(item.entryId, block);
        blocks.push(block);
      }
    } else if (ofActivity && activity !== null) {
      if (last?.kind === "activity") last.items.push(item);
      else blocks.push({ kind: "activity", id: activity, items: [item] });
    } else {
      blocks.push(item);
    }
  }
  return blocks;
}

/** What a block is while it is written as once it is stored, where its id changes. */
export const blockKey = (block: TranscriptBlock): string =>
  block.kind === "message" && block.message !== undefined
    ? `text:${block.message}:${block.texts}`
    : block.id;

/** The items a block holds: itself for an item. */
function blockItems(block: TranscriptBlock): readonly TranscriptItem[] {
  return "items" in block ? block.items : [block];
}

/**
 * What a transcript still growing is on: the last block holding a call without its answer, and that
 * call; without one, its last block. Another may follow the runs it waits on ({@link RunsBlock}). A
 * call of its own comes before those runs: it works, where they are only waited for.
 */
export function blockInHand(blocks: readonly TranscriptBlock[]): {
  block: TranscriptBlock | undefined;
  call: ToolCallItem | undefined;
} {
  let held: { block: TranscriptBlock; call: ToolCallItem } | undefined;
  for (const block of blocks) {
    for (const item of blockItems(block)) {
      if (item.kind !== "tool" || item.state !== "running") continue;
      const waitedFor = block.kind !== "activity" && held?.block.kind === "activity";
      if (!waitedFor) held = { block, call: item };
    }
  }
  return held ?? { block: blocks[blocks.length - 1], call: undefined };
}

/**
 * Where a transcript still growing shows that its agent works. `line`: on the activity it is on.
 * `text`: what it writes shows it, for as long as it grows. `none`: it waits, and what it waits for
 * (a run, a question, an external tool) says so. `row`: nothing above says it, the row under it does.
 */
export type WorkPlace = "line" | "text" | "none" | "row";

export function workPlace(blocks: readonly TranscriptBlock[]): WorkPlace {
  const { block, call } = blockInHand(blocks);
  if (block?.kind === "activity") return "line";
  if (call || (block?.kind === "tool" && block.question)) return "none";
  return block?.kind === "message" && block.role === "assistant" ? "text" : "row";
}

export const blockHoldsItem = (block: TranscriptBlock, itemId: string): boolean =>
  blockItems(block).some((item) => item.id === itemId);

/**
 * The blocks drawn open. A block is as the reader set it (`open`); left alone, it is open while it
 * is the one a transcript still growing is on ({@link blockInHand}), for a reader who follows the
 * work (`autoOpen`, `activity-auto-open.ts`), and while it holds the item a link names.
 */
export function openBlocks(
  blocks: readonly TranscriptBlock[],
  state: {
    open: Readonly<Record<string, boolean>>;
    running: boolean;
    autoOpen: boolean;
    focusItemId?: string | null | undefined;
  },
): Set<string> {
  const inHand = state.autoOpen && state.running ? blockInHand(blocks).block : undefined;
  const ids = new Set<string>();
  for (const block of blocks) {
    if (block.kind !== "activity") continue;
    const open =
      state.open[block.id] ??
      (block === inHand || (!!state.focusItemId && blockHoldsItem(block, state.focusItemId)));
    if (open) ids.add(block.id);
  }
  return ids;
}

/** What an activity's line reads off its items. */
export interface ActivityFacts {
  calls: number;
  /** Calls the server stamped lookups when they were made: counted as consultations. */
  lookups: number;
  actions: number;
  failed: number;
  /** Each run of consecutive reasoning items is one step. */
  reasoningRuns: number;
  /** Without a call made: its reasoning's first line, and whether there is more to open. */
  title: string;
  saysMore: boolean;
  /** What its calls acted on, in order. */
  subjects: PresentationSubject[];
}

export function activityFacts(items: readonly ActivityItem[]): ActivityFacts {
  let reasoningRuns = 0;
  let inRun = false;
  const calls: ToolCallItem[] = [];
  const reasoning: string[] = [];
  for (const item of items) {
    const isReasoning = item.kind === "reasoning";
    if (isReasoning && !inRun) reasoningRuns += 1;
    inRun = isReasoning;
    if (item.kind === "tool") calls.push(item);
    else if (item.kind === "reasoning") reasoning.push(item.content);
  }
  const lookups = calls.filter((call) => call.lookup).length;
  const alone = calls.length === 0;
  let title = "";
  if (alone) {
    for (const text of reasoning) {
      title = reasoningTitle(text);
      if (title) break;
    }
  }
  return {
    calls: calls.length,
    lookups,
    actions: calls.length - lookups,
    failed: calls.filter((call) => call.state === "error" || call.state === "interrupted").length,
    reasoningRuns,
    title,
    // A reasoning followed by calls being written stays in reach under their line.
    saysMore: alone && (reasoningSaysMore(reasoning.join("\n")) || (reasoningRuns > 0 && !inRun)),
    subjects: calls.flatMap((call) => {
      const subject = presentationSubject(call.presentation);
      return subject ? [subject] : [];
    }),
  };
}

/**
 * Tool calls counted as an activity's line and the chat's context panel say them:
 * « 3 consultations · 1 action », a zero part left out.
 */
export function activityCounts(
  t: TranscriptTranslate,
  { lookups, actions }: { lookups: number; actions: number },
): string {
  return [
    lookups > 0 ? t("tool.reads.done", { count: lookups }) : null,
    actions > 0 ? t("tool.actions.done", { count: actions }) : null,
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");
}

/**
 * What a call's detail shows: its output (`toolOutputOf`), and what its failure says, read through
 * `outcomePayloadOf`; a flagged failure's output is left out once its message says it.
 */
export function toolCallOutcome(item: Pick<ToolCallItem, "response" | "state">): {
  output: unknown;
  error?: string;
} {
  const response = item.response;
  if (!response) return { output: undefined };
  const error =
    item.state === "error" ? extractErrorMessage(outcomePayloadOf(response.response)) : undefined;
  return {
    output: response.is_error && error ? undefined : toolOutputOf(response.response),
    ...(error ? { error } : {}),
  };
}

/** What an external tool answered. */
export function externalToolResult(item: ClientResultItem): unknown {
  return item.answer ?? toolOutputOf(item.response.response);
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/** The label of each step type; a type this reader does not know reads as a system step. */
const STEP_LABEL_KEYS: Record<string, string> = {
  compaction: "transcript.step.compaction",
  warning: "transcript.step.warning",
  error: "transcript.step.error",
  retry: "transcript.step.retry",
  deadline: "transcript.step.deadline",
  reprompt: "transcript.step.reprompt",
  output: "transcript.step.output",
  file_published: "transcript.step.file_published",
  log: "transcript.step.log",
  runtime_ready: "transcript.step.runtime_ready",
  child_run_alert: "transcript.step.child_run_alert",
};

/** What a `child_run_alert` says of its run, by its `reason`. */
const ALERT_REASON_KEYS: Record<string, string> = {
  silent: "transcript.step.child_run_alert.silent",
  deadline: "transcript.step.child_run_alert.deadline",
};

/** The warnings worded here; any other says its stored message. */
const WARNING_KEYS: Record<string, string> = {
  appstrate_tools_not_given: "transcript.step.warning.appstrate_tools_not_given",
  appstrate_tools_unavailable: "transcript.step.warning.appstrate_tools_unavailable",
  events_lost: "transcript.step.warning.events_lost",
  model_fallback: "transcript.step.warning.model_fallback",
};

/** A run as a step names it: its name, else its agent's id, else its own. */
function runName(run: Record<string, unknown>): string | undefined {
  return stringOf(run.name) ?? stringOf(run.packageId) ?? stringOf(run.id);
}

/** Each run that ended, by its name ({@link runName}) with its status. */
function endedRunsText(
  runs: readonly Record<string, unknown>[],
  t: TranscriptTranslate,
): string | undefined {
  const lines = runs.flatMap((run) => {
    const name = runName(run);
    const status = stringOf(run.status);
    if (!name) return [];
    return [status ? `${name} · ${t(`common:status.${status}`)}` : name];
  });
  return lines.length > 0 ? lines.join(", ") : undefined;
}

/**
 * How a step reads on its line: its label, and what it says as the run stored it (a log's line, a
 * warning's or an error's message, a published file's name), but the warnings of
 * {@link WARNING_KEYS}; an error leads with its category, a step telling runs ended reads as those
 * runs ({@link endedRunsText}), and one opening on the answer to a proposed change of settings says so.
 */
export function stepText(
  step: StepEntry,
  t: TranscriptTranslate,
): { label: string; detail?: string } {
  const ended = endedRunsText(endedRuns(step) ?? [], t);
  if (ended) return { label: ended };
  const data = asRecordOrNull(step.data) ?? {};
  // A nudge before the deadline carries its `fraction` and says its own message; the chat's record
  // of a turn the deadline cut carries `deadline_ms`, and is worded here.
  const deadlineCut =
    step.type === "deadline" && data.deadline_ms !== undefined && data.fraction === undefined;
  const label = t(
    deadlineCut
      ? "transcript.step.deadline_cut"
      : step.type === "reprompt" && data.reason === PROPOSAL_ANSWERED_REASON
        ? "transcript.step.reprompt.proposal_answered"
        : (STEP_LABEL_KEYS[step.type] ?? "transcript.step.other"),
  );
  let detail: string | undefined;
  switch (step.type) {
    case "file_published":
      detail = stringOf(data.name) ?? stringOf(data.uri);
      break;
    case "error": {
      const code = stringOf(data.error_category) ?? stringOf(data.code);
      const category =
        code && (MODEL_ERROR_CATEGORIES as readonly string[]).includes(code)
          ? t(`transcript.error_category.${code}`)
          : code;
      const message = stringOf(data.message);
      detail = category && message ? `${category} · ${message}` : (message ?? category);
      break;
    }
    case "child_run_alert": {
      const reason = ALERT_REASON_KEYS[stringOf(data.reason) ?? ""];
      const parts = [runName(asRecordOrNull(data.run) ?? {}), reason && t(reason)];
      detail = parts.filter(Boolean).join(" · ") || undefined;
      break;
    }
    case "warning": {
      const key = WARNING_KEYS[stringOf(data.code) ?? ""];
      detail = key
        ? t(key, typeof data.count === "number" ? { count: data.count } : undefined)
        : (stringOf(data.message) ?? stringOf(data.code));
      break;
    }
    case "compaction":
    case "output":
    case "runtime_ready":
      detail = undefined;
      break;
    default:
      detail = deadlineCut
        ? t("transcript.step.deadline_cut.detail", {
            minutes: Math.max(1, Math.round(Number(data.deadline_ms) / 60_000)),
          })
        : (stringOf(data.message) ?? stringOf(data.code));
  }
  return detail ? { label, detail } : { label };
}

/** An item's level: a failed or interrupted call is an error, a step has its own. */
function itemLevel(item: TranscriptItem): "info" | "warn" | "error" {
  if (item.kind === "tool") {
    return item.state === "error" || item.state === "interrupted" ? "error" : "info";
  }
  if (item.kind === "step") {
    if (item.step.level === "error") return "error";
    if (item.step.level === "warn") return "warn";
  }
  return "info";
}

export const TRANSCRIPT_FILTERS = ["messages", "tools", "steps", "warnings", "errors"] as const;
export type TranscriptFilter = (typeof TRANSCRIPT_FILTERS)[number];

function matchesFilter(item: TranscriptItem, filter: TranscriptFilter): boolean {
  switch (filter) {
    case "messages":
      return (
        item.kind === "message" ||
        item.kind === "reasoning" ||
        item.kind === "client_result" ||
        isAgentLog(item)
      );
    case "tools":
      return item.kind === "tool" || item.kind === "preparing";
    case "steps":
      return item.kind === "step" && !isAgentLog(item);
    case "warnings":
      return itemLevel(item) === "warn";
    case "errors":
      return itemLevel(item) === "error";
  }
}

function jsonOf(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

export function userPartText(part: UserPart): string {
  switch (part.type) {
    case "text":
      return part.content;
    case "file":
      return part.name ?? part.uri;
    case "agent_launch":
      return part.title;
    case "integration_resumed":
      return part.name ?? part.packageId ?? "";
    case "agent_answer":
      return agentAnswerText(part);
  }
}

/** What a reply to an agent says: the choices taken and the person's own words. */
export function agentAnswerText({
  reply,
}: Pick<Extract<UserPart, { type: "agent_answer" }>, "reply">): string {
  if ("skipped" in reply) return "";
  return reply.answers
    .flatMap(({ choices = [], text }) => [...choices, text ?? []].flat())
    .join("\n");
}

/** The text a message holds, without the files and the rest beside it. */
export function writtenText({ parts }: MessageItem): string {
  return parts.map((part) => (part.type === "text" ? part.content : "")).join("");
}

/** Who a message is from, or what the run was given to read. */
export function messageText({ role, toAssistant }: MessageItem, t: TranscriptTranslate): string {
  if (role === "system") return t("transcript.system.label");
  if (role === "assistant") return t("transcript.role.assistant");
  return t(toAssistant ? "transcript.role.toAssistant" : "transcript.role.user");
}

/** The line of a reasoning: its title. */
export function reasoningText({ redacted, content }: ReasoningItem, t: TranscriptTranslate) {
  if (redacted) return t("transcript.reasoning.redacted");
  return reasoningTitle(content) || t("reasoning.done");
}

/** The line of the calls being written. */
export function preparingText(item: PreparingCallsItem, t: TranscriptTranslate): string {
  return t("tool.preparing", { count: item.count });
}

/** How a call is named on its line and in a search. */
export function toolCallText(item: ToolCallItem, t: TranscriptTranslate) {
  return showCall(
    {
      toolName: item.name,
      args: item.arguments,
      presentation: item.presentation,
      packageId: runCallOf(item)?.packageId,
      client: item.client,
    },
    t,
  );
}

interface Search {
  /** Trimmed and lower-cased in `locale`. */
  query: string;
  locale: string;
  t: TranscriptTranslate;
}

const lowered = (locale: string, ...parts: (string | undefined)[]): string =>
  parts.filter(Boolean).join(" ").toLocaleLowerCase(locale);

/**
 * What a response says, lower-cased, read once per stored part: a search goes through every one of
 * them at each keystroke, and one can be large.
 */
const responseTexts = new WeakMap<ToolResponsePart, { locale: string; text: string }>();

function responseText(item: ToolCallItem | ClientResultItem, locale: string): string {
  const { response } = item;
  if (!response) return "";
  const read = responseTexts.get(response);
  if (read?.locale === locale) return read.text;
  let text: string;
  if (item.kind === "tool") {
    const { output, error } = toolCallOutcome(item);
    text = lowered(locale, jsonOf(output), error);
  } else {
    text = lowered(locale, jsonOf(externalToolResult(item)));
  }
  responseTexts.set(response, { locale, text });
  return text;
}

/** What an item's line says, lower-cased; a call by every name it goes by. */
function shownText(item: TranscriptItem, { locale, t }: Search): string {
  switch (item.kind) {
    case "message":
      return item.role === "assistant"
        ? lowered(locale, ...item.parts.map(userPartText))
        : lowered(locale, messageText(item, t));
    case "reasoning":
      return lowered(locale, reasoningTitle(item.content));
    case "tool": {
      const { label, idText } = toolCallText(item, t);
      return lowered(locale, item.name, label, idText);
    }
    case "client_result":
      return `${lowered(locale, item.name)} ${responseText(item, locale)}`;
    case "preparing":
      return lowered(locale, preparingText(item, t));
    case "step": {
      const { label, detail } = stepText(item.step, t);
      return lowered(locale, item.step.type, label, detail);
    }
  }
}

/** What else an item holds, lower-cased. */
function heldText(item: TranscriptItem, { locale }: Search): string {
  switch (item.kind) {
    case "message":
      return item.role === "assistant" ? "" : lowered(locale, ...item.parts.map(userPartText));
    case "reasoning":
      return lowered(locale, item.content);
    case "tool":
      return `${lowered(locale, jsonOf(item.arguments))} ${responseText(item, locale)}`;
    case "step":
      return lowered(locale, jsonOf(item.step.data));
    default:
      return "";
  }
}

/**
 * Whether an item holds a query its line does not say: a call's arguments, response or error, a
 * reasoning, what the run was given to read, a step's data. Never a call drawn as its run, whose line
 * is the run's.
 */
export function foundInside(item: TranscriptItem, search: Search): boolean {
  const { query } = search;
  if (!query || (item.kind === "tool" && isRunCall(item))) return false;
  return !shownText(item, search).includes(query) && heldText(item, search).includes(query);
}

/** The items a filter set and a search keep, in order; an empty set and query keep every item. */
export function filterTranscriptItems(
  items: readonly TranscriptItem[],
  { filters, ...search }: Search & { filters: readonly TranscriptFilter[] },
): TranscriptItem[] {
  const { query } = search;
  return items.filter(
    (item) =>
      (filters.length === 0 || filters.some((filter) => matchesFilter(item, filter))) &&
      (!query || shownText(item, search).includes(query) || heldText(item, search).includes(query)),
  );
}

/** How many items each filter would keep: the run's overview counts them. */
export function transcriptCounts(
  items: readonly TranscriptItem[],
): Record<TranscriptFilter, number> {
  const counts: Record<TranscriptFilter, number> = {
    messages: 0,
    tools: 0,
    steps: 0,
    warnings: 0,
    errors: 0,
  };
  for (const item of items) {
    for (const filter of TRANSCRIPT_FILTERS) if (matchesFilter(item, filter)) counts[filter] += 1;
  }
  return counts;
}

/** The transcript as plain text, one item per paragraph: what « copy » puts on the clipboard. */
export function transcriptAsText(items: readonly TranscriptItem[], t: TranscriptTranslate): string {
  return items.map((item) => itemAsText(item, t)).join("\n\n");
}

/** One item as plain text. */
export function itemAsText(item: TranscriptItem, t: TranscriptTranslate): string {
  switch (item.kind) {
    case "message":
      return `[${item.role}] ${item.parts.map(userPartText).join("\n")}`;
    case "reasoning":
      return `[reasoning] ${item.redacted ? t("transcript.reasoning.redacted") : item.content}`;
    case "tool": {
      const shown = toolCallText(item, t);
      const { output, error } = toolCallOutcome(item);
      const tool = item.client ? "external_tool" : "tool";
      const head = `[${tool}:${item.state}] ${shown.label}${shown.idText ? ` ${shown.idText}` : ""}`;
      const args = item.arguments === undefined ? "" : `\n  ${jsonOf(item.arguments)}`;
      const result = error
        ? `\n  → ${error}`
        : output === undefined
          ? ""
          : `\n  → ${jsonOf(output)}`;
      return head + args + result;
    }
    case "client_result":
      return `[external_tool:result] ${item.name}\n  → ${jsonOf(externalToolResult(item))}`;
    case "preparing":
      return `[tool] ${preparingText(item, t)}`;
    case "step": {
      const { label, detail } = stepText(item.step, t);
      return `[${item.step.type}] ${label}${detail ? ` · ${detail}` : ""}`;
    }
  }
}

/**
 * What a running activity is on: the reasoning it ends on (its first line once that line is whole:
 * a label growing word by word would push what follows it), the calls being written, or the last
 * call in progress; `undefined` while the model thinks and says nothing of it yet.
 */
export function activityStep(
  items: readonly ActivityItem[],
  t: TranscriptTranslate,
): { label: string; idText?: string } | undefined {
  const last = items[items.length - 1];
  if (last?.kind === "reasoning") {
    const text = last.content.trimStart();
    const label = text.includes("\n") && reasoningTitle(text);
    return label ? { label } : undefined;
  }
  if (last?.kind === "preparing") return { label: preparingText(last, t) };
  // Calls made together end in any order.
  const calls = items.filter((item) => item.kind === "tool" && item.state === "running");
  const call = calls[calls.length - 1] as ToolCallItem | undefined;
  if (!call) return undefined;
  const { label, idText } = toolCallText(call, t);
  return idText ? { label, idText } : { label };
}

/**
 * The step a transcript still growing is on: its running activity's, or the run it waits on, by its
 * name; `undefined` when it has none to tell.
 */
export function stepInHand(
  blocks: readonly TranscriptBlock[],
  t: TranscriptTranslate,
): string | undefined {
  const { block, call } = blockInHand(blocks);
  if (block?.kind === "activity") return activityStep(block.items, t)?.label;
  if (block?.kind !== "runs" || !call) return undefined;
  return runCallLabel(call.arguments, runCallOf(call)?.packageId) ?? t("run.fallbackLabel");
}

/** The activity still moves: a reasoning or calls being written, a call unanswered. */
export function activityRunning(items: readonly ActivityItem[]): boolean {
  return items.some((item) => {
    switch (item.kind) {
      case "reasoning":
        return item.live;
      case "tool":
        return item.state === "running";
      case "preparing":
        return true;
    }
  });
}
