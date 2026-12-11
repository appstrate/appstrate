// SPDX-License-Identifier: Apache-2.0

/**
 * The sidecar stops on its own: the lifetime deadline armed at boot runs the one termination path
 * (drain, teardown, exit) exactly once, no deadline is armed without a lifetime, and a connect run
 * whose result was read exits after a fixed delay while still answering a second read.
 */

import { describe, expect, it } from "bun:test";
import { SIDECAR_AUTH_HEADER } from "@appstrate/core/sidecar-types";
import { createConnectResultApp } from "../connect-result.ts";
import {
  armLifetimeDeadline,
  CONNECT_RESULT_EXIT_DELAY_MS,
  createBootTeardown,
  createTermination,
  scheduleTimeout,
  type ScheduleFn,
} from "../lifetime.ts";

/** A clock the test advances: timers fire when `advance` passes their due time. */
function manualClock() {
  let now = 0;
  const timers: Array<{ due: number; fn: () => void; cancelled: boolean }> = [];
  const schedule: ScheduleFn = (fn, ms) => {
    const timer = { due: now + ms, fn, cancelled: false };
    timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };
  const advance = (ms: number) => {
    now += ms;
    for (const timer of timers.filter((t) => !t.cancelled && t.due <= now)) {
      timer.cancelled = true;
      timer.fn();
    }
  };
  return { schedule, advance, pending: () => timers.filter((t) => !t.cancelled).length };
}

function recordingTermination() {
  const calls: string[] = [];
  const terminate = createTermination({
    drain: async () => void calls.push("drain"),
    teardown: async () => void calls.push("teardown"),
    exit: (code) => void calls.push(`exit:${code}`),
  });
  return { calls, terminate };
}

describe("lifetime deadline", () => {
  it("fires at the deadline: drain, teardown, exit — once", async () => {
    const clock = manualClock();
    const { calls, terminate } = recordingTermination();
    const reasons: string[] = [];
    let stopped: Promise<void> | undefined;
    armLifetimeDeadline(
      3,
      (reason) => {
        reasons.push(reason);
        return (stopped = terminate(reason));
      },
      clock.schedule,
    );
    clock.advance(2_999);
    expect(reasons).toEqual([]);
    clock.advance(1);
    // The deadline itself started the stop: nothing else called it.
    expect(reasons).toEqual(["lifetime"]);
    await stopped;
    expect(calls).toEqual(["drain", "teardown", "exit:0"]);
    // A SIGTERM arriving after the deadline shares the same stop.
    await terminate("sigterm");
    expect(calls).toEqual(["drain", "teardown", "exit:0"]);
  });

  it("fires on the real clock after its lifetime, not before", async () => {
    const { calls, terminate } = recordingTermination();
    let stopped: Promise<void> | undefined;
    const startedAt = performance.now();
    let firedAt = 0;
    armLifetimeDeadline(0.05, (reason) => {
      firedAt = performance.now();
      return (stopped = terminate(reason));
    });
    await Bun.sleep(30);
    expect(stopped).toBeUndefined();
    for (let i = 0; i < 100 && stopped === undefined; i++) await Bun.sleep(10);
    await stopped;
    expect(firedAt - startedAt).toBeGreaterThanOrEqual(45);
    expect(calls).toEqual(["drain", "teardown", "exit:0"]);
  });

  it("arms nothing without a lifetime", () => {
    const clock = manualClock();
    const { terminate } = recordingTermination();
    expect(armLifetimeDeadline(undefined, terminate, clock.schedule)).toBeNull();
    expect(clock.pending()).toBe(0);
  });

  it("exits even when a step fails or hangs past the bound", async () => {
    const calls: string[] = [];
    const terminate = createTermination({
      drain: async () => {
        throw new Error("platform gone");
      },
      teardown: () => new Promise<void>(() => {}),
      exit: (code) => void calls.push(`exit:${code}`),
      timeoutMs: 20,
    });
    await terminate("lifetime");
    expect(calls).toEqual(["exit:0"]);
  });

  it("holds a delay longer than one timer can", async () => {
    let fired = false;
    const cancel = scheduleTimeout(() => (fired = true), 2 ** 31 + 1_000);
    await Bun.sleep(20);
    expect(fired).toBe(false);
    cancel();
  });
});

describe("connect result read", () => {
  it("exits a fixed delay after the first read, and a second read before that still answers", async () => {
    const clock = manualClock();
    const { calls, terminate } = recordingTermination();
    const token = "lifetime-test-token";
    const app = createConnectResultApp({
      sidecarAuthToken: token,
      result: Promise.resolve({ error: "refused" }),
      onResultRead: () => {
        clock.schedule(() => void terminate("connect_result_read"), CONNECT_RESULT_EXIT_DELAY_MS);
      },
    });
    const read = () =>
      app.request("/connect/result?wait_ms=100", { headers: { [SIDECAR_AUTH_HEADER]: token } });

    expect(await (await read()).json()).toEqual({ error: "refused" });
    expect(clock.pending()).toBe(1);
    clock.advance(CONNECT_RESULT_EXIT_DELAY_MS - 1);
    expect(await (await read()).json()).toEqual({ error: "refused" });
    // Only the first read schedules the exit.
    expect(clock.pending()).toBe(1);
    expect(calls).toEqual([]);
    clock.advance(1);
    await terminate("connect_result_read");
    expect(calls).toEqual(["drain", "teardown", "exit:0"]);
  });

  it("a poll answered 204 is not a read", async () => {
    let reads = 0;
    const app = createConnectResultApp({
      sidecarAuthToken: "t",
      result: new Promise(() => {}),
      onResultRead: () => reads++,
    });
    expect(
      (await app.request("/connect/result", { headers: { [SIDECAR_AUTH_HEADER]: "t" } })).status,
    ).toBe(204);
    expect(reads).toBe(0);
  });
});

describe("teardown during the integration boot", () => {
  /** A boot whose termination may come at any step: before, during or after the boot. */
  function bootUnderTermination() {
    const calls: string[] = [];
    const boot = createBootTeardown();
    const terminate = createTermination({
      teardown: boot.teardown,
      exit: (code) => void calls.push(`exit:${code}`),
    });
    const adapter = { shutdown: async () => void calls.push("adapter.shutdown") };
    const result = { shutdown: async () => void calls.push("boot.shutdown") };
    return { calls, boot, terminate, adapter, result };
  }

  it("a stop before the adapter is prepared has nothing to tear down", async () => {
    const { calls, terminate } = bootUnderTermination();
    await terminate("sigterm");
    expect(calls).toEqual(["exit:0"]);
  });

  it("a stop while the boot is spawning runners shuts the adapter down, which stops them", async () => {
    const { calls, boot, terminate, adapter } = bootUnderTermination();
    boot.adapterPrepared(adapter);
    await terminate("lifetime");
    expect(calls).toEqual(["adapter.shutdown", "exit:0"]);
  });

  it("a stop after the boot returned runs the boot's own shutdown", async () => {
    const { calls, boot, terminate, adapter, result } = bootUnderTermination();
    boot.adapterPrepared(adapter);
    boot.booted(result);
    await terminate("sigterm");
    expect(calls).toEqual(["boot.shutdown", "exit:0"]);
  });
});
