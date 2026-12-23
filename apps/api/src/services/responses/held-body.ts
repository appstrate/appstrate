// SPDX-License-Identifier: Apache-2.0

/**
 * The body of an answer that lasts as long as a run: opened at once, written as the run goes, and
 * kept alive in between so that no proxy or client takes the silence for a dead connection.
 */

/** Chunks the client has not read yet, past which {@link HeldBody.drained} waits. */
const HIGH_WATER = 100;

/** Chunks waiting past which the client is one that no longer reads. */
const MAX_WAITING = 2_000;

/** Below the shortest silence the usual proxies cut a connection at (60 s). */
const KEEP_ALIVE_MS = 15_000;

/** Keep-alive periods a client may read nothing of what is waiting before it is taken for gone. */
const STALLED_PERIODS = 4;

export interface HeldBody {
  readable: ReadableStream<Uint8Array>;
  /** Does nothing once the body is closed or its client gone. */
  write(text: string): void;
  /** Resolves once little enough is waiting, or the client is gone. */
  drained(): Promise<void>;
  close(): void;
}

export function holdBody(options: {
  /** Written when nothing else was: what the format ignores. */
  keepAlive: string;
  /** Called once if the client leaves, or stops reading, before the body is closed. */
  onGone: () => void;
  keepAliveMs?: number;
}): HeldBody {
  const { keepAlive, onGone, keepAliveMs = KEEP_ALIVE_MS } = options;
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let open = true;
  let written = 0;
  /** `written` and the chunks read, as the last tick saw them. */
  let before = { written: 0, read: 0 };
  let stalled = 0;
  const waiters: (() => void)[] = [];

  const release = () => {
    for (const resolve of waiters.splice(0)) resolve();
  };
  const settle = () => {
    open = false;
    clearInterval(timer);
    release();
  };
  const readable = new ReadableStream<Uint8Array>(
    {
      start: (opened) => {
        controller = opened;
      },
      pull: release,
      cancel: () => {
        if (!open) return;
        settle();
        onGone();
      },
    },
    { highWaterMark: HIGH_WATER },
  );
  const waiting = () => HIGH_WATER - controller.desiredSize!;
  const drop = () => {
    settle();
    controller.error(new Error("The client stopped reading"));
    onGone();
  };
  const write = (text: string) => {
    if (!open) return;
    controller.enqueue(encoder.encode(text));
    written += 1;
    if (waiting() > MAX_WAITING) drop();
  };
  const timer = setInterval(() => {
    const read = written - waiting();
    stalled = waiting() > 0 && read === before.read ? stalled + 1 : 0;
    if (stalled === STALLED_PERIODS) return drop();
    if (written === before.written && waiting() === 0) write(keepAlive);
    before = { written, read };
  }, keepAliveMs);

  return {
    readable,
    write,
    drained: () =>
      !open || waiting() < HIGH_WATER
        ? Promise.resolve()
        : new Promise((resolve) => {
            waiters.push(resolve);
          }),
    close: () => {
      if (!open) return;
      settle();
      controller.close();
    },
  };
}
