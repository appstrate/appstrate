// SPDX-License-Identifier: Apache-2.0

/**
 * How much of an integration tool's answer the MCP server hands back to one caller, and how many
 * such answers it holds at once. An external MCP client keeps the inline bounds its context can
 * hold. A loop of this process (a chat turn, a run holding the Appstrate tools) receives up to one
 * loop limit, which it turns into a link read in chunks.
 *
 * What is bounded for a loop, per process: a call able to hold more than
 * `RESOURCE_TEXT_MAX_BYTES` of bodies (an `api_call` whose bodies' caps add up past it, and every
 * remote tool call, whose exchange is read under 2 MiB) takes one of its caller's
 * {@link LOOP_LARGE_CALLS_PER_CALLER} slots before it dispatches anything, and keeps it until its
 * result is assembled; a call waiting for one has sent nothing and holds no body. An `api_call`'s
 * bodies are capped so that together they never pass the loop limit (each one at its share of
 * it). A caller is a run, a conversation (the signed claim of its loopback bearer), else the user
 * the bearer acts for ({@link loopCallerKey}); one only ever waits on its own calls, never on
 * another caller's slow server. The calls of one turn run in parallel, a chat's and a run's alike,
 * so the large ones of a caller hold at most {@link LOOP_LARGE_CALLS_PER_CALLER} × the loop limit
 * of bodies (8 MiB; with the copies their route, the MCP result and its serialization make of
 * them), and any other call at most `RESOURCE_TEXT_MAX_BYTES`. How many callers there are is not
 * bounded here: the chat module caps its turns in flight per process (`CHAT_PI_MAX_CONCURRENCY`, 6
 * by default, so 48 MiB), the run gate the runs that hold a seat (`RUN_LOOP_MAX_CONCURRENCY`, 100
 * by default, so 800 MiB if every one holds the tools and fills its slots); a run waiting on a run
 * it launched gives its seat back while its other calls go on. A caller's slots are dropped once it
 * has no call held or waiting.
 *
 * A loop is told apart by the method its request authenticated with, a bearer only this process
 * mints ({@link DispatchContext.loopCaller}), never by a value a third-party client can send:
 * the loop limit is a memory lever. The texts and schemas a caller reads (`api_call`'s
 * `max_response_bytes`, the usage of a remote tool) are built from its own bounds; the MCP
 * tools' own descriptors name no limit, so a tool surface cached for the chat is the chat's.
 */

import { RESOURCE_TEXT_MAX_BYTES } from "@appstrate/mcp-transport";
import { largeBodyGate } from "@appstrate/runner-pi/large-result";
import type { Actor } from "../../lib/actor.ts";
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

/** A caller's calls able to hold a large answer, at once: its own slots, nobody else's. */
const LOOP_LARGE_CALLS_PER_CALLER = 4;

/** Each caller with a large call held or waiting: its slots, and how many calls use them. */
const loopCallers = new Map<string, { gate: ReturnType<typeof largeBodyGate>; calls: number }>();

/**
 * The caller a loop's request counts its large calls for: the run or the conversation that issued
 * it, else the user it acts for.
 */
export function loopCallerKey(
  issuer: { runId: string } | { chatSessionId: string | null },
  actor: Actor,
): string {
  if ("runId" in issuer) return `run:${issuer.runId}`;
  const { chatSessionId } = issuer;
  return chatSessionId !== null ? `session:${chatSessionId}` : `${actor.type}:${actor.id}`;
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
