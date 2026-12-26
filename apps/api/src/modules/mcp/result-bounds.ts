// SPDX-License-Identifier: Apache-2.0

/**
 * How much of an integration tool's answer the MCP server hands back to one caller, and how many
 * such answers it holds at once (`docs/architecture/INTEGRATIONS_RUNTIME.md`, "Through MCP"). An
 * external client keeps the inline bounds its context can hold. A loop of this process (a chat
 * message, a run holding the Appstrate tools) receives up to one loop limit, which it turns into a
 * link read in chunks.
 *
 * The loop limit is a memory lever: a loop is told apart by a bearer only this process mints
 * ({@link DispatchContext.loopCaller}), never by a value a client can send, and its calls able to
 * hold a large answer wait for a slot before they dispatch anything.
 */

import { RESOURCE_TEXT_MAX_BYTES } from "@appstrate/mcp-transport";
import { largeBodyGate } from "@appstrate/runner-pi/large-result";
import type { DispatchContext } from "./api-call-batch.ts";

/**
 * Body bytes one result carries for an external client, across all its entries, counted as the
 * bodies weigh JSON-escaped, and so the most `max_response_bytes` may ask for one. A result
 * travels twice (text and `structuredContent`): 256 KiB of bodies keeps it under the ~1 MB
 * practical MCP response limit.
 */
const MAX_RESULT_BYTES = 256 * 1024;

/** An external client's cap on one text body: the sidecar's inline budget (~8 000 tokens). */
const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024;

/**
 * What one result carries for a loop, `api_call` and remote tools alike: the bound a remote
 * MCP exchange is read under already. Past it, the cut is announced as it is for any caller.
 */
const LOOP_RESULT_MAX_BYTES = 2 * 1024 * 1024;

/** A caller's calls able to hold a large answer, at once: it waits on nobody else's slow server. */
const LOOP_LARGE_CALLS_PER_CALLER = 4;

/** Each caller with a large call held or waiting: its slots, and how many calls use them. */
const loopCallers = new Map<string, { gate: ReturnType<typeof largeBodyGate>; calls: number }>();

/** The caller a loop's request counts its large calls for: the run that issued it. */
export function loopCallerKey(runId: string): string {
  return `run:${runId}`;
}

/** How many callers have a large call held or waiting. */
export function loopCallersWithLargeCalls(): number {
  return loopCallers.size;
}

/** Runs `call` on one of `caller`'s slots, its entry dropped once no call of it is held or waiting. */
async function onCallerSlot<T>(
  caller: string,
  signal: AbortSignal | undefined,
  call: () => Promise<T>,
): Promise<T> {
  let entry = loopCallers.get(caller);
  if (!entry) {
    entry = { gate: largeBodyGate(LOOP_LARGE_CALLS_PER_CALLER), calls: 0 };
    loopCallers.set(caller, entry);
  }
  entry.calls += 1;
  try {
    const slot = await entry.gate.acquire(signal);
    try {
      return await call();
    } finally {
      slot.release();
    }
  } finally {
    entry.calls -= 1;
    if (entry.calls === 0) loopCallers.delete(caller);
  }
}

/** What a call may hold: an `api_call`'s bodies' caps added up, or a remote tool's exchange. */
type HeldBytes = number | "exchange";

export interface ResultBounds {
  /** Bytes one result carries, all entries together; past it, an announced cut. */
  resultBytes: number;
  /** The most `max_response_bytes` may ask for one body. */
  maxBodyBytes: number;
  /** What `max_response_bytes` says of its default and of the result, for the caller's schema. */
  bodyCapDescription: string;
  /**
   * The cap each body of a batch of `requests` is read under, `asked` when the call names one,
   * and whether it was lowered to the batch's share of its result.
   */
  bodyCap(requests: number, asked: number | undefined): { cap: number; shared: boolean };
  /** Runs `call`, after taking what a call able to hold `held` needs; released however it ends. */
  admit<T>(held: HeldBytes, signal: AbortSignal | undefined, call: () => Promise<T>): Promise<T>;
}

const EXTERNAL_RESULT_BOUNDS: ResultBounds = {
  resultBytes: MAX_RESULT_BYTES,
  maxBodyBytes: MAX_RESULT_BYTES,
  bodyCapDescription:
    `Cap on each text body (default ${DEFAULT_MAX_RESPONSE_BYTES}). One result carries at ` +
    `most ${MAX_RESULT_BYTES} bytes of bodies, all entries together.`,
  bodyCap: (_requests, asked) => ({ cap: asked ?? DEFAULT_MAX_RESPONSE_BYTES, shared: false }),
  admit: (_held, _signal, call) => call(),
};

const loopResultBounds = (caller: string): ResultBounds => ({
  resultBytes: LOOP_RESULT_MAX_BYTES,
  maxBodyBytes: LOOP_RESULT_MAX_BYTES,
  bodyCapDescription:
    `Cap on each text body (default ${LOOP_RESULT_MAX_BYTES}). One result carries at most ` +
    `${LOOP_RESULT_MAX_BYTES} bytes of bodies, all entries together: in a batch, each body is ` +
    "cut at its share of that at most.",
  // A batch's bodies share the result: 50 requests never hold 50 times the limit.
  bodyCap: (requests, asked) => {
    const wanted = asked ?? LOOP_RESULT_MAX_BYTES;
    const share = Math.floor(LOOP_RESULT_MAX_BYTES / Math.max(1, requests));
    return { cap: Math.min(wanted, share), shared: share < wanted };
  },
  admit: (held, signal, call) =>
    held !== "exchange" && held <= RESOURCE_TEXT_MAX_BYTES
      ? call()
      : onCallerSlot(caller, signal, call),
});

/** The bounds of the caller `ctx` dispatches for. */
export function resultBounds(ctx: Pick<DispatchContext, "loopCaller">): ResultBounds {
  return ctx.loopCaller !== undefined ? loopResultBounds(ctx.loopCaller) : EXTERNAL_RESULT_BOUNDS;
}
