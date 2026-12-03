// SPDX-License-Identifier: Apache-2.0

/**
 * Recovery of a turn's stream after its connection dropped (pure, no React, no DOM).
 *
 * A turn outlives its connection: the server keeps generating, records the
 * stream, and serves it again from `GET …/sessions/:id/stream`. The AI SDK
 * reconnects there twice only: when the conversation mounts, and when a tab
 * that lost its stream in the background becomes visible again. A connection
 * that drops under a VISIBLE tab — a proxy cutting an idle stream, a network
 * change, a server restart — ended on an error until the page was reloaded.
 *
 * This is the missing trigger. From the SDK's own events it decides when to
 * reconnect, and tells the conversation it is still running meanwhile, so the
 * thread neither shows the transport's error nor sends the queued messages into
 * a turn the server is still answering:
 *
 *   - `opened()` — the server answered the turn with a stream: from here on
 *     there is something to reconnect to. A send that never reached the server
 *     (offline when sent) is not recovered: its error is the truth.
 *   - `finished({ isDisconnect: true })` — the stream dropped: reconnect after
 *     a backoff.
 *   - `reconnected(true)` — the server is replaying the turn: the SDK rebuilds
 *     the message from the replay, the attempt budget is whole again.
 *   - `reconnected(false)` — nothing is generating any more: the turn ended
 *     during the cut, and the stored conversation is the reply.
 *   - `failed()` before any answer — the reconnect itself failed (still
 *     offline): try again, until the budget is spent.
 *
 * Once the budget is spent the transport's error shows, as it did before, and
 * a network coming back (`retry`) starts over.
 */

/** Waits before each consecutive reconnect that did not reach the server's stream. */
export const RECOVERY_BACKOFF_MS: readonly number[] = [500, 1_000, 2_000, 4_000, 8_000, 15_000];

/** What a recovery asks of the conversation it recovers. */
interface StreamRecoveryActions {
  /** Reconnect to the turn's stream (`chat.resumeStream`). */
  resume: () => unknown;
  /** The turn ended while disconnected: show the conversation as the server stores it. */
  reconcile: () => void;
}

interface StreamRecoveryOptions {
  /** Tests only; production takes {@link RECOVERY_BACKOFF_MS}. */
  backoffMs?: readonly number[];
  /** Tests only; production takes the global timers. */
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

export interface StreamRecovery {
  /**
   * Hand over the conversation's actions. Late-bound: the recovery exists before the chat it
   * drives (the transport and the SDK's callbacks report to it), and both actions change with
   * the render that holds them.
   */
  attach: (actions: StreamRecoveryActions) => void;
  /** Whether a dropped stream is being recovered: the turn is to be shown as running. */
  getSnapshot: () => boolean;
  subscribe: (listener: () => void) => () => void;
  /** The transport's answer to a send: the turn's stream is open. */
  opened: () => void;
  /** The SDK's `onFinish`: a stream (first or resumed) ended. */
  finished: (event: { isDisconnect: boolean }) => void;
  /** The SDK's `onError`: a stream errored, or a reconnect did not go through. */
  failed: () => void;
  /** The transport's answer to a reconnect: a stream to replay, or nothing generating. */
  reconnected: (hasStream: boolean) => void;
  /** The network is back: start over if the budget was spent offline. */
  retry: () => void;
  /** The user stopped the turn, or the conversation unmounted: stand down. */
  cancel: () => void;
}

/**
 * Where a recovery stands. `waiting`: a reconnect is scheduled. `connecting`:
 * the reconnect request is out. `replaying`: its stream is being read.
 * `exhausted`: the budget was spent without reaching the server.
 */
type Phase = "idle" | "waiting" | "connecting" | "replaying" | "exhausted";

export function createStreamRecovery(options: StreamRecoveryOptions = {}): StreamRecovery {
  const backoffMs = options.backoffMs ?? RECOVERY_BACKOFF_MS;
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer =
    options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));

  let actions: StreamRecoveryActions | undefined;

  let phase: Phase = "idle";
  /** Consecutive reconnects that did not reach the server's stream. */
  let attempts = 0;
  /** The server has a stream for the turn in flight. */
  let streamOpened = false;
  let timer: unknown;
  const listeners = new Set<() => void>();

  const recovering = (): boolean =>
    phase === "waiting" || phase === "connecting" || phase === "replaying";

  const enter = (next: Phase): void => {
    const before = recovering();
    phase = next;
    if (before !== recovering()) for (const listener of listeners) listener();
  };

  const disarm = (): void => {
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
  };

  /** Schedule the next reconnect, or give up once the budget is spent. */
  const schedule = (): void => {
    disarm();
    const wait = backoffMs[attempts];
    if (wait === undefined) {
      enter("exhausted");
      return;
    }
    attempts += 1;
    enter("waiting");
    timer = setTimer(() => {
      timer = undefined;
      enter("connecting");
      actions?.resume();
    }, wait);
  };

  const standDown = (): void => {
    disarm();
    attempts = 0;
    streamOpened = false;
    enter("idle");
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
    },
    finished: ({ isDisconnect }) => {
      // Anything but a drop of an open stream is the turn's own ending — its
      // reply, its error, or a send that never left.
      if (isDisconnect && streamOpened) schedule();
      else standDown();
    },
    failed: () => {
      // A stream's error is followed by `finished`, which decides. Only a
      // reconnect that got no answer ends here.
      if (phase === "connecting") schedule();
    },
    reconnected: (hasStream) => {
      if (hasStream) {
        disarm();
        attempts = 0;
        streamOpened = true;
        enter("replaying");
        return;
      }
      // Asked by this recovery or by the SDK's own reconnect, the answer means
      // the same: the partial reply on screen will get no more bytes.
      const wasRecovering = recovering() || phase === "exhausted";
      standDown();
      if (wasRecovering) actions?.reconcile();
    },
    retry: () => {
      if (phase !== "exhausted") return;
      attempts = 0;
      schedule();
    },
    cancel: standDown,
  };
}
