// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState } from "react";

/**
 * How long the server must keep saying « not generating » before the page stops waiting on a turn
 * it believes runs. The row it reads is refreshed after a send is accepted, and a read begun just
 * before can land just after: a short silence is not an answer.
 */
const SERVER_IDLE_GRACE_MS = 5_000;

/**
 * The server says no turn of this conversation runs, and has said so for the grace period while
 * no send is out and the transcript did not move. A turn whose process died writes no `turn_end`,
 * and a message in progress whose `settled` never comes would keep the page running; this is what
 * ends the wait. `activity` changes whenever the transcript does: a turn still writing restarts
 * the grace, so a stale « not generating » never cuts a reply that is arriving.
 */
export function useServerSaysIdle(
  serverGenerating: boolean | undefined,
  sending: boolean,
  activity: unknown,
  graceMs: number = SERVER_IDLE_GRACE_MS,
): boolean {
  const idleNow = serverGenerating === false && !sending;
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    if (!idleNow) return;
    const timer = setTimeout(() => setIdle(true), graceMs);
    return () => {
      clearTimeout(timer);
      setIdle(false);
    };
  }, [idleNow, graceMs, activity]);
  return idle;
}

/**
 * Whether the conversation runs: a send is out, a reply to an accepted send has not ended, the
 * model writes, or the server says a turn this page did not send runs. The server's own « idle »
 * ends the waits that nothing else would end (see {@link useServerSaysIdle}).
 */
export function conversationRunning({
  sending,
  awaitingReply,
  writing,
  serverGenerating,
  endsOpen,
  serverSaysIdle,
}: {
  sending: boolean;
  awaitingReply: boolean;
  writing: boolean;
  serverGenerating: boolean | undefined;
  endsOpen: boolean;
  serverSaysIdle: boolean;
}): boolean {
  if (sending) return true;
  if (serverSaysIdle) return false;
  return awaitingReply || writing || (serverGenerating === true && endsOpen);
}
