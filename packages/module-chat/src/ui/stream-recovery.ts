// SPDX-License-Identifier: Apache-2.0

/**
 * Recovery of a turn's stream after its connection dropped (pure, no React, no DOM).
 *
 * A turn outlives its connection: the server keeps generating, records the stream, and serves it
 * again from `GET …/sessions/:id/stream`. The AI SDK reconnects there when the conversation mounts
 * and when a backgrounded tab becomes visible again, never when a connection drops under a visible
 * tab. This is that missing trigger: it reconnects with a jittered backoff, and reports the turn
 * as still running meanwhile.
 *
 * A drop is told from the stream itself, not from the browser's error: the server ends every turn
 * with a `finish` chunk (after an `error` chunk when it failed), so a stream that stops without
 * either was cut, whether the connection errored or was closed cleanly by a hop in between.
 */

/** Longest wait before each consecutive reconnect that did not reach the server's stream. */
const RECOVERY_BACKOFF_MS: readonly number[] = [500, 1_000, 2_000, 4_000, 8_000, 15_000];

/** What a recovery asks of the conversation it recovers. */
interface StreamRecoveryActions {
  /** Reconnect to the turn's stream (`chat.resumeStream`). */
  resume: () => unknown;
  /** The turn ended while disconnected: show the conversation as the server stores it. */
  reconcile: () => Promise<void>;
}

interface StreamRecoveryOptions {
  /** Tests only; production takes {@link RECOVERY_BACKOFF_MS}, the global timers and `Math.random`. */
  backoffMs?: readonly number[];
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  random?: () => number;
}

/** What the transport reports of the streams it hands to the SDK. */
export interface StreamObserver {
  /** The server answered a send with the turn's stream: there is something to reconnect to. */
  opened: () => void;
  /** The server's answer to a reconnect: a stream to replay, or nothing generating any more. */
  reconnected: (hasStream: boolean) => void;
  /** The server ended the turn on the stream being read. */
  settled: () => void;
}

export interface StreamRecovery extends StreamObserver {
  /** Late-bound: the recovery exists before the chat it drives, whose actions change per render. */
  attach: (actions: StreamRecoveryActions) => void;
  /** Whether a dropped stream is being recovered: the turn is to be shown as running. */
  getSnapshot: () => boolean;
  subscribe: (listener: () => void) => () => void;
  /** The SDK's `onFinish`: a stream (first or resumed) stopped. */
  finished: (event: { isAbort: boolean }) => void;
  /** The SDK's `onError`: a stream errored, or a reconnect did not go through. */
  failed: () => void;
  /** The network is back: start over if the budget was spent offline. */
  retry: () => void;
  /** The user stopped the turn, or the conversation unmounted: stand down. */
  cancel: () => void;
}

/**
 * `waiting`: a reconnect is scheduled. `connecting`: its request is out. `replaying`: its stream is
 * being read. `reconciling`: the stored conversation is being fetched. `exhausted`: the budget was
 * spent without reaching the server, and the transport's error shows.
 */
type Phase = "idle" | "waiting" | "connecting" | "replaying" | "reconciling" | "exhausted";

export function createStreamRecovery(options: StreamRecoveryOptions = {}): StreamRecovery {
  const backoffMs = options.backoffMs ?? RECOVERY_BACKOFF_MS;
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer =
    options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const random = options.random ?? Math.random;

  let actions: StreamRecoveryActions | undefined;
  let phase: Phase = "idle";
  /** Consecutive reconnects that did not reach the server's stream. */
  let attempts = 0;
  /** The server has a stream for the turn in flight. */
  let streamOpened = false;
  /** That stream carried the turn's end. */
  let turnSettled = false;
  let timer: unknown;
  const listeners = new Set<() => void>();

  const recovering = (): boolean => phase !== "idle" && phase !== "exhausted";

  const enter = (next: Phase): void => {
    const before = recovering();
    phase = next;
    if (before !== recovering()) for (const listener of listeners) listener();
  };

  const disarm = (): void => {
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
  };

  const standDown = (): void => {
    disarm();
    attempts = 0;
    streamOpened = false;
    enter("idle");
  };

  /** Schedule the next reconnect, or give up once the budget is spent. */
  const schedule = (): void => {
    disarm();
    const wait = backoffMs[attempts];
    if (wait === undefined) {
      // What is sent from here on is a new turn, with no stream yet.
      streamOpened = false;
      enter("exhausted");
      return;
    }
    attempts += 1;
    enter("waiting");
    // Jitter, so the clients of a restarted server do not come back in step.
    timer = setTimer(
      () => {
        timer = undefined;
        enter("connecting");
        actions?.resume();
      },
      wait * (0.5 + random() * 0.5),
    );
  };

  return {
    attach: (next) => {
      actions = next;
    },
    getSnapshot: recovering,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    opened: () => {
      streamOpened = true;
      turnSettled = false;
    },
    settled: () => {
      turnSettled = true;
    },
    finished: ({ isAbort }) => {
      if (!isAbort && streamOpened && !turnSettled) schedule();
      else standDown();
    },
    failed: () => {
      // A stream's error is followed by `finished`, which decides. Only a reconnect that got no
      // answer ends here.
      if (phase === "connecting") schedule();
    },
    reconnected: (hasStream) => {
      if (hasStream) {
        disarm();
        attempts = 0;
        streamOpened = true;
        turnSettled = false;
        enter("replaying");
        return;
      }
      if (phase === "idle") return;
      // The partial reply on screen will get no more bytes. Still running until the stored
      // conversation replaced it, so nothing is sent into the gap.
      disarm();
      enter("reconciling");
      void (actions?.reconcile() ?? Promise.resolve())
        .catch(() => {
          // Best-effort: a reload shows the same stored conversation.
        })
        .finally(() => {
          if (phase === "reconciling") standDown();
        });
    },
    retry: () => {
      if (phase !== "exhausted") return;
      attempts = 0;
      schedule();
    },
    cancel: standDown,
  };
}
