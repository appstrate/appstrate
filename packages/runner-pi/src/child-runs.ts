// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The child runs a loop launched (`start_run`), as the runner sees them: a port the host injects
 * ({@link ChildRunPort}), and what the runner does with it ({@link createChildRunNotices}).
 *
 * A child's end reaches its parent one of two ways. While the parent's loop works, the notice is
 * steered in: Pi delivers it at the next turn boundary. Once the loop settles, the parent does not
 * end while a run it descends to lives: it waits, and each batch of ends starts a wake-up turn
 * with every tool. A notice is recorded as a `child_run_ended` step when it reaches the model.
 */

import { transcriptStep } from "@appstrate/afps-runtime/events";
import type { TranscriptStepEntry } from "./transcript/driver.ts";

/** A child run that ended, as its parent is told. */
export interface ChildRunEnd {
  runId: string;
  packageId: string | null;
  status: string;
  /** What `start_run` returns for the run once it ended. */
  payload: Record<string, unknown>;
}

/** A run descending from the loop's run that is still alive. */
export interface LivingRun {
  runId: string;
  packageId: string | null;
}

/** The host's view of the runs the loop's run launched. */
export interface ChildRunPort {
  /** `listener` is called each time an end becomes ready to take. Returns the unsubscribe. */
  onEnd(listener: () => void): () => void;
  /** Every end ready now, oldest first; an end is taken once. */
  take(): ChildRunEnd[];
  /** The runs descending from the loop's run that are still alive. */
  living(): Promise<LivingRun[]>;
  /**
   * The ends ready, waiting for one while a descendant lives; `null` once none lives and no end
   * is left to take. The loop holds no run slot while this waits.
   */
  next(signal: AbortSignal): Promise<ChildRunEnd[] | null>;
}

/** The session surface the notices drive. */
export interface NoticeSession {
  readonly isStreaming: boolean;
  steer(text: string): Promise<unknown>;
  getSteeringMessages(): readonly string[];
  clearQueue(): { steering: string[] };
  subscribe(listener: (event: unknown) => void): unknown;
}

/** The model-facing text of a batch of ends. */
export function childRunNoticeText(ends: readonly ChildRunEnd[], living: number): string {
  const head =
    ends.length === 1
      ? "A child run you launched with `start_run` ended. Its result, as `start_run` returns it:"
      : `${ends.length} child runs you launched with \`start_run\` ended. Their results, as \`start_run\` returns them:`;
  const tail =
    living === 0
      ? "No run you launched is still running: what you answer in this turn is this run's final answer."
      : `${living} run${living === 1 ? "" : "s"} launched from this run ${living === 1 ? "is" : "are"} still running. ` +
        "You are told when each of your child runs ends. End your turn to wait for them, and " +
        "cancel with `cancel_run` any you no longer need: this run ends only once none is running.";
  const results = ends.map((end) => JSON.stringify(end.payload)).join("\n");
  return `${head}\n${results}\n\n${tail}`;
}

/** Why `output` is refused while a run descending from this one lives; `undefined` otherwise. */
export async function outputRefusal(port: ChildRunPort): Promise<string | undefined> {
  const living = await port.living();
  if (living.length === 0) return undefined;
  const names = living
    .map((run) => (run.packageId ? `${run.runId} (${run.packageId})` : run.runId))
    .join(", ");
  return (
    `\`output\` cannot be called while runs launched from this run are still running: ${names}. ` +
    "End your turn to wait for them (you are told when each of your child runs ends), or cancel " +
    "with `cancel_run` the ones you no longer need, then call `output`."
  );
}

/** The step recording a notice the model received. */
function childRunEndedStep(
  ends: readonly ChildRunEnd[],
  living: number,
  text: string,
): TranscriptStepEntry {
  return transcriptStep("child_run_ended", "info", {
    message: text,
    runs: ends.map((end) => ({ id: end.runId, packageId: end.packageId, status: end.status })),
    living,
  });
}

/** The text of a Pi user message (a string, or its text parts). */
function userText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return content
    .map((part) =>
      part && typeof part === "object" && (part as { type?: unknown }).type === "text"
        ? String((part as { text?: unknown }).text ?? "")
        : "",
    )
    .join("");
}

interface NoticeOptions {
  port: ChildRunPort;
  session: NoticeSession;
  emitStep: (step: TranscriptStepEntry) => Promise<void>;
}

export interface ChildRunNotices {
  /**
   * After the loop settled: waits while a descendant lives, and runs a wake-up turn per batch of
   * ends. Returns once none lives, or as soon as `stop()` holds or `signal` aborts.
   */
  settle(opts: {
    prompt: (text: string) => Promise<unknown>;
    signal: AbortSignal | undefined;
    stop: () => boolean;
  }): Promise<void>;
  dispose(): void;
}

export function createChildRunNotices({ port, session, emitStep }: NoticeOptions): ChildRunNotices {
  // Ends taken from the port and not delivered yet: steered texts by their text, and the ends a
  // steer missed (queued after Pi's last turn boundary), owed to the next wake-up turn.
  const steered = new Map<string, { ends: ChildRunEnd[]; living: number }>();
  const owed: ChildRunEnd[] = [];
  // One operation at a time: a live steer and the settle loop never take the same ends.
  let chain: Promise<void> = Promise.resolve();
  const serial = (work: () => Promise<void>): Promise<void> => {
    chain = chain.then(work).catch(() => {});
    return chain;
  };

  const unsubscribeSession = session.subscribe((event) => {
    const e = event as { type?: unknown; message?: { role?: unknown; content?: unknown } };
    if (e.type !== "message_start" || e.message?.role !== "user") return;
    const text = userText(e.message.content);
    const notice = text === undefined ? undefined : steered.get(text);
    if (!notice || text === undefined) return;
    steered.delete(text);
    void emitStep(childRunEndedStep(notice.ends, notice.living, text)).catch(() => {});
  });

  const unsubscribePort = port.onEnd(() => {
    void serial(async () => {
      if (!session.isStreaming) return;
      const ends = port.take();
      if (ends.length === 0) return;
      const living = (await port.living()).length;
      const text = childRunNoticeText(ends, living);
      steered.set(text, { ends, living });
      await session.steer(text);
    });
  });

  /** Takes back the notices Pi still holds queued: the loop settled before delivering them. */
  const reclaim = (): void => {
    const queued = new Set(session.getSteeringMessages());
    const undelivered = [...steered.keys()].filter((text) => queued.has(text));
    if (undelivered.length === 0) return;
    const { steering } = session.clearQueue();
    for (const text of undelivered) {
      owed.push(...steered.get(text)!.ends);
      steered.delete(text);
    }
    // Clearing took the other steers queued too (a deadline nudge): they stay owed to the model.
    for (const text of steering) if (!undelivered.includes(text)) void session.steer(text);
  };

  return {
    async settle({ prompt, signal, stop }) {
      const waitSignal = signal ?? new AbortController().signal;
      for (;;) {
        if (waitSignal.aborted || stop()) return;
        let ends: ChildRunEnd[] = [];
        await serial(async () => {
          reclaim();
          ends = [...owed.splice(0), ...port.take()];
        });
        if (ends.length === 0) {
          const next = await port.next(waitSignal);
          if (next === null || waitSignal.aborted) return;
          ends = next;
          if (ends.length === 0) continue;
        }
        const living = (await port.living()).length;
        const text = childRunNoticeText(ends, living);
        // A wake-up turn's notice is its prompt, which Pi echoes as no entry: recorded here.
        await emitStep(childRunEndedStep(ends, living, text));
        await prompt(text);
      }
    },
    dispose() {
      unsubscribePort();
      if (typeof unsubscribeSession === "function") unsubscribeSession();
    },
  };
}
