// SPDX-License-Identifier: Apache-2.0

/**
 * The chat's bounds on integration tool calls (`result-bounds.ts`), dispatch injected: a chat call
 * able to hold a large answer takes one of its chat caller's slots before it sends anything and
 * keeps it until its result is assembled, a smaller one never waits, a caller never waits on
 * another's calls, and a slot comes back however the call ends. Through the real endpoint and the proxy routes, the limits themselves are covered in
 * `src/modules/mcp/test/integration/integration-tools.test.ts`.
 */

import { describe, it, expect } from "bun:test";
import type { AppstrateRequestExtra } from "@appstrate/mcp-transport";
import {
  executeApiCall,
  type DispatchContext,
} from "../../../../src/modules/mcp/api-call-batch.ts";
import {
  loopCallerKey,
  loopCallersWithLargeCalls,
  resultBounds,
} from "../../../../src/modules/mcp/result-bounds.ts";
import { noExtra } from "./helpers.ts";

const TOOL = {
  name: "acme_items__api_call",
  integration_package_id: "@acme/items",
  connection_ids: [],
  connection_required: false,
};
const get = { method: "GET" as const, target: "https://api.example.com/v1/items" };
const MIB = 1024 * 1024;
/** A chat caller's slots for calls able to hold a large answer. */
const SLOTS = 4;

/** A dispatch that holds every request until the test answers or fails it. */
function heldDispatch() {
  const sent: Array<{ answer: () => void; fail: (err: unknown) => void }> = [];
  const dispatch = (req: Request) =>
    new Promise<Response>((resolve, reject) => {
      req.signal.addEventListener("abort", () => reject(req.signal.reason), { once: true });
      sent.push({
        answer: () =>
          resolve(
            new Response("ok", {
              headers: {
                "content-type": "text/plain",
                "Proxy-Status": "appstrate; received-status=200",
              },
            }),
          ),
        fail: reject,
      });
    });
  return { sent, dispatch };
}

/** The two chat callers of these tests: two conversations. */
const A = loopCallerKey({ chatSessionId: "chat_a" }, { type: "user", id: "user_a" });
const B = loopCallerKey({ chatSessionId: "chat_b" }, { type: "user", id: "user_b" });

const chat = (dispatch: DispatchContext["dispatch"], caller = A): DispatchContext => ({
  origin: "https://test.local",
  authHeaders: new Headers({ authorization: "Bearer tok" }),
  dispatch,
  loopCaller: caller,
});
const external = (dispatch: DispatchContext["dispatch"]): DispatchContext => ({
  origin: "https://test.local",
  authHeaders: new Headers({ authorization: "Bearer tok" }),
  dispatch,
});

const call = (
  ctx: DispatchContext,
  args: Record<string, unknown> = { requests: [get] },
  extra: AppstrateRequestExtra = noExtra,
) => executeApiCall(ctx, TOOL, args as never, extra, undefined);

/** Resolves once `condition` holds, or fails after `ms`. */
async function until(condition: () => boolean, ms = 2_000): Promise<void> {
  const deadline = performance.now() + ms;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(5);
  }
}

/** Every slot of chat caller `caller` (A unless named) held by a large call the test keeps in flight. */
async function holdEverySlot(caller = A) {
  const held = heldDispatch();
  const ctx = chat(held.dispatch, caller);
  const calls = Array.from({ length: SLOTS }, () => call(ctx));
  await until(() => held.sent.length === SLOTS);
  return {
    ...held,
    ctx,
    async release() {
      for (const request of held.sent) request.answer();
      await Promise.all(calls);
    },
  };
}

describe("the chat's large integration calls in flight", () => {
  it("sends nothing of a caller's fifth large call until one of its own returns", async () => {
    const slots = await holdEverySlot();
    try {
      const fifth = call(slots.ctx);
      await Bun.sleep(50);
      // Waiting, it has sent nothing: no fifth body is buffered anywhere.
      expect(slots.sent).toHaveLength(SLOTS);

      slots.sent[0]!.answer();
      await until(() => slots.sent.length === SLOTS + 1);
      slots.sent[SLOTS]!.answer();
      expect("code" in (await fifth)).toBe(false);
    } finally {
      await slots.release();
    }
  });

  it("never delays a caller's large call while another holds every slot of its own on calls that never return", async () => {
    // Caller A's slow server: four calls it never answers.
    const slow = await holdEverySlot(A);
    try {
      const other = heldDispatch();
      const answered = call(chat(other.dispatch, B));
      await until(() => other.sent.length === 1);
      other.sent[0]!.answer();
      expect("code" in (await answered)).toBe(false);
      // Nor a remote tool's exchange of B's.
      let ran = false;
      await resultBounds({ loopCaller: B }).admit("exchange", undefined, async () => {
        ran = true;
      });
      expect(ran).toBe(true);
      expect(slow.sent).toHaveLength(SLOTS);
    } finally {
      await slow.release();
    }
  });

  it("drops a caller's slots once none of its calls is held or waiting", async () => {
    expect(loopCallersWithLargeCalls()).toBe(0);
    const a = await holdEverySlot(A);
    const b = await holdEverySlot(B);
    const waiting = call(a.ctx);
    expect(loopCallersWithLargeCalls()).toBe(2);
    await b.release();
    expect(loopCallersWithLargeCalls()).toBe(1);
    a.sent[0]!.answer();
    await until(() => a.sent.length === SLOTS + 1);
    a.sent[SLOTS]!.answer();
    await waiting;
    await a.release();
    expect(loopCallersWithLargeCalls()).toBe(0);
  });

  it("counts a conversation's large calls apart from its user's other conversations", () => {
    const user = { type: "user" as const, id: "user_a" };
    expect(loopCallerKey({ chatSessionId: "chat_a" }, user)).not.toBe(
      loopCallerKey({ chatSessionId: "chat_c" }, user),
    );
    // A bearer carrying no conversation counts for its user.
    expect(loopCallerKey({ chatSessionId: null }, user)).toBe(
      loopCallerKey({ chatSessionId: null }, user),
    );
    expect(loopCallerKey({ chatSessionId: null }, user)).not.toBe(
      loopCallerKey({ chatSessionId: "chat_a" }, user),
    );
  });

  it("holds a slot for a batch whose bodies together may pass the inline cap", async () => {
    const slots = await holdEverySlot();
    try {
      // Two requests share the 2 MiB result: 1 MiB each, 2 MiB together.
      const batch = call(slots.ctx, { requests: [get, get] });
      await Bun.sleep(50);
      expect(slots.sent).toHaveLength(SLOTS);
      slots.sent[0]!.answer();
      await until(() => slots.sent.length === SLOTS + 2);
      for (const request of slots.sent.slice(SLOTS)) request.answer();
      await batch;
    } finally {
      await slots.release();
    }
  });

  it("never holds back a call whose bodies stay under the inline cap, nor an external client's", async () => {
    const slots = await holdEverySlot();
    try {
      // Each one is sent at once: its dispatch is reached while every slot is held.
      const reached: number[] = [];
      const probe =
        (index: number): DispatchContext["dispatch"] =>
        async () => {
          reached.push(index);
          return new Response("ok", {
            headers: {
              "content-type": "text/plain",
              "Proxy-Status": "appstrate; received-status=200",
            },
          });
        };
      await Promise.all([
        call(chat(probe(0)), { requests: [get], max_response_bytes: 512 * 1024 }),
        call(chat(probe(1)), { requests: [get, get], max_response_bytes: 512 * 1024 }),
        call(external(probe(2)), { requests: [get] }),
      ]);
      expect(new Set(reached)).toEqual(new Set([0, 1, 2]));
    } finally {
      await slots.release();
    }
  });

  it("gives its slot back when the call fails or is aborted, and unqueues an aborted waiter", async () => {
    /** How a call ended, its handler attached before it can reject. */
    const outcome = (promise: Promise<unknown>) =>
      promise.then(
        () => "answered",
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      );
    const withSignal = (signal: AbortSignal) => ({ signal }) as unknown as AppstrateRequestExtra;

    const slots = await holdEverySlot();
    // A waiter aborted while queued leaves the queue without ever taking a slot.
    const queued = new AbortController();
    const waiter = outcome(call(slots.ctx, { requests: [get] }, withSignal(queued.signal)));
    queued.abort(new Error("turn ended"));
    expect(await waiter).toBe("turn ended");

    // Every slot comes back: two calls whose dispatch failed, then two aborted mid-flight.
    slots.sent[0]!.fail(new Error("socket closed"));
    slots.sent[1]!.fail(new Error("socket closed"));
    await slots.release();

    const again = heldDispatch();
    const aborts = [new AbortController(), new AbortController()];
    const inFlight = aborts.map((controller) =>
      outcome(call(chat(again.dispatch), { requests: [get] }, withSignal(controller.signal))),
    );
    await until(() => again.sent.length === 2);
    for (const controller of aborts) controller.abort(new Error("turn ended"));
    expect(await Promise.all(inFlight)).toEqual(["turn ended", "turn ended"]);

    // Four large calls are sent at once again: no slot was kept by a failed or aborted call.
    const after = heldDispatch();
    const four = Array.from({ length: SLOTS }, () => call(chat(after.dispatch)));
    await until(() => after.sent.length === SLOTS);
    for (const request of after.sent) request.answer();
    await Promise.all(four);
    expect(loopCallersWithLargeCalls()).toBe(0);
  });

  it("holds a slot for a remote tool's call whatever it answers, never an external client's", async () => {
    const slots = await holdEverySlot();
    try {
      let ran = false;
      const remote = resultBounds({ loopCaller: A }).admit("exchange", undefined, async () => {
        ran = true;
      });
      await Bun.sleep(50);
      expect(ran).toBe(false);
      await resultBounds({}).admit("exchange", undefined, async () => {});
      slots.sent[0]!.answer();
      await remote;
      expect(ran).toBe(true);
    } finally {
      await slots.release();
    }
  });

  it("caps a chat batch's bodies at their share of the result, a single body at the limit", () => {
    const bounds = resultBounds({ loopCaller: A });
    expect(bounds.bodyCap(1, undefined)).toEqual({ cap: 2 * MIB, shared: false });
    expect(bounds.bodyCap(4, undefined)).toEqual({ cap: MIB / 2, shared: true });
    // Asked for more than its share, a batch body still gets its share.
    expect(bounds.bodyCap(4, 2 * MIB)).toEqual({ cap: MIB / 2, shared: true });
    expect(bounds.bodyCap(4, 1000)).toEqual({ cap: 1000, shared: false });
    expect(resultBounds({}).bodyCap(4, undefined)).toEqual({ cap: 32 * 1024, shared: false });
  });
});
