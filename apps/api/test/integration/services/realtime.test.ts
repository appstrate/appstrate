// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, beforeAll, afterEach, mock } from "bun:test";
import { sql } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  addSubscriber,
  beginStreamAuthorization,
  removeSubscriber,
  initRealtime,
  type RealtimeEvent,
  type StreamIdentity,
} from "../../../src/services/realtime.ts";
import { eventData, pgNotify } from "../../helpers/sse.ts";

/**
 * Helper: wait for async PG LISTEN delivery.
 */
function wait(ms = 100): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Track subscriber IDs added during tests so afterEach can clean them up. */
const activeSubscribers: string[] = [];

function trackSubscriber(id: string) {
  activeSubscribers.push(id);
}

describe("realtime service (integration)", () => {
  // Initialize PG LISTEN channels once for the entire suite.
  beforeAll(async () => {
    await initRealtime();
  });

  afterEach(() => {
    // Remove all subscribers registered during the test.
    for (const id of activeSubscribers) {
      removeSubscriber(id);
    }
    activeSubscribers.length = 0;
  });

  // ── addSubscriber / removeSubscriber lifecycle ──────────────

  describe("subscriber lifecycle", () => {
    it("addSubscriber registers and removeSubscriber unregisters", async () => {
      const send = mock((_e: RealtimeEvent) => {});
      const id = "lifecycle-sub";
      trackSubscriber(id);

      addSubscriber({
        id,
        filter: { readAll: true, orgId: "org-lifecycle", spaceId: "space-lifecycle" },
        send,
      });

      // Subscriber should receive matching events.
      await pgNotify("run_update", {
        org_id: "org-lifecycle",
        space_id: "space-lifecycle",
        id: "exec1",
        status: "running",
      });
      await wait();
      expect(send).toHaveBeenCalledTimes(1);

      // After removal, no more events.
      removeSubscriber(id);
      send.mockClear();

      await pgNotify("run_update", {
        org_id: "org-lifecycle",
        space_id: "space-lifecycle",
        id: "exec2",
        status: "running",
      });
      await wait();
      expect(send).not.toHaveBeenCalled();
    });
  });

  // ── run_update dispatching ────────────────────────────

  describe("run_update", () => {
    it("dispatches to subscriber matching orgId and spaceId", async () => {
      const send = mock((_e: RealtimeEvent) => {});
      const id = "sub-org-match";
      trackSubscriber(id);

      addSubscriber({ id, filter: { readAll: true, orgId: "org1", spaceId: "space1" }, send });

      await pgNotify("run_update", {
        org_id: "org1",
        space_id: "space1",
        id: "exec-1",
        status: "running",
        package_id: "pkg-1",
      });
      await wait();

      expect(send).toHaveBeenCalledTimes(1);
      const call = send.mock.calls[0]![0]!;
      expect(call.event).toBe("run_update");
      // Verify snake_case is converted to camelCase.
      expect(eventData(call, "run_update")).toMatchObject({
        orgId: "org1",
        spaceId: "space1",
        id: "exec-1",
        status: "running",
        packageId: "pkg-1",
      });
    });

    it("does not dispatch to subscriber with different orgId (cross-org isolation)", async () => {
      const sendOrg1 = mock((_e: RealtimeEvent) => {});
      const sendOrg2 = mock((_e: RealtimeEvent) => {});
      trackSubscriber("sub-org1");
      trackSubscriber("sub-org2");

      addSubscriber({
        id: "sub-org1",
        filter: { readAll: true, orgId: "org-alpha", spaceId: "space-alpha" },
        send: sendOrg1,
      });
      addSubscriber({
        id: "sub-org2",
        filter: { readAll: true, orgId: "org-beta", spaceId: "space-beta" },
        send: sendOrg2,
      });

      await pgNotify("run_update", {
        org_id: "org-alpha",
        space_id: "space-alpha",
        id: "exec-x",
        status: "success",
      });
      await wait();

      expect(sendOrg1).toHaveBeenCalledTimes(1);
      expect(sendOrg2).not.toHaveBeenCalled();
    });

    it("does not dispatch to subscriber with different spaceId (cross-space isolation)", async () => {
      const sendSpace1 = mock((_e: RealtimeEvent) => {});
      const sendSpace2 = mock((_e: RealtimeEvent) => {});
      trackSubscriber("sub-space1");
      trackSubscriber("sub-space2");

      addSubscriber({
        id: "sub-space1",
        filter: { readAll: true, orgId: "org-shared", spaceId: "space-one" },
        send: sendSpace1,
      });
      addSubscriber({
        id: "sub-space2",
        filter: { readAll: true, orgId: "org-shared", spaceId: "space-two" },
        send: sendSpace2,
      });

      await pgNotify("run_update", {
        org_id: "org-shared",
        space_id: "space-one",
        id: "exec-iso",
        status: "running",
      });
      await wait();

      expect(sendSpace1).toHaveBeenCalledTimes(1);
      expect(sendSpace2).not.toHaveBeenCalled();
    });

    it("filters by runId when set", async () => {
      const send = mock((_e: RealtimeEvent) => {});
      const id = "sub-exec-filter";
      trackSubscriber(id);

      addSubscriber({
        id,
        filter: { readAll: true, orgId: "org-ef", spaceId: "space-ef", runId: "target-exec" },
        send,
      });

      // Non-matching run ID should be filtered out.
      await pgNotify("run_update", {
        org_id: "org-ef",
        space_id: "space-ef",
        id: "other-exec",
        status: "running",
      });
      await wait();
      expect(send).not.toHaveBeenCalled();

      // Matching run ID should be dispatched.
      await pgNotify("run_update", {
        org_id: "org-ef",
        space_id: "space-ef",
        id: "target-exec",
        status: "success",
      });
      await wait();
      expect(send).toHaveBeenCalledTimes(1);
      expect(eventData(send.mock.calls[0]![0]!, "run_update").id).toBe("target-exec");
    });

    it("filters by packageId when set", async () => {
      const send = mock((_e: RealtimeEvent) => {});
      const id = "sub-pkg-filter";
      trackSubscriber(id);

      addSubscriber({
        id,
        filter: { readAll: true, orgId: "org-pf", spaceId: "space-pf", packageId: "target-pkg" },
        send,
      });

      // Non-matching package ID should be filtered out.
      await pgNotify("run_update", {
        org_id: "org-pf",
        space_id: "space-pf",
        id: "exec-a",
        status: "running",
        package_id: "wrong-pkg",
      });
      await wait();
      expect(send).not.toHaveBeenCalled();

      // Matching package ID should be dispatched.
      await pgNotify("run_update", {
        org_id: "org-pf",
        space_id: "space-pf",
        id: "exec-b",
        status: "running",
        package_id: "target-pkg",
      });
      await wait();
      expect(send).toHaveBeenCalledTimes(1);
      expect(eventData(send.mock.calls[0]![0]!, "run_update").packageId).toBe("target-pkg");
    });
  });

  // ── run_log_insert dispatching ────────────────────────

  describe("run_log_insert", () => {
    it("non-admin does not receive debug logs", async () => {
      const send = mock((_e: RealtimeEvent) => {});
      const id = "sub-non-admin";
      trackSubscriber(id);

      addSubscriber({
        id,
        filter: { readAll: true, orgId: "org-log", spaceId: "space-log", isAdmin: false },
        send,
      });

      await pgNotify("run_log_insert", {
        org_id: "org-log",
        space_id: "space-log",
        run_id: "exec-log-1",
        level: "debug",
        message: "debug info",
      });
      await wait();

      expect(send).not.toHaveBeenCalled();

      // Non-debug logs should still be received.
      await pgNotify("run_log_insert", {
        org_id: "org-log",
        space_id: "space-log",
        run_id: "exec-log-1",
        level: "info",
        message: "info log",
      });
      await wait();

      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]![0]!.event).toBe("run_log");
    });

    it("admin receives debug logs", async () => {
      const send = mock((_e: RealtimeEvent) => {});
      const id = "sub-admin";
      trackSubscriber(id);

      addSubscriber({
        id,
        filter: {
          readAll: true,
          orgId: "org-log-admin",
          spaceId: "space-log-admin",
          isAdmin: true,
        },
        send,
      });

      await pgNotify("run_log_insert", {
        org_id: "org-log-admin",
        space_id: "space-log-admin",
        run_id: "exec-log-2",
        level: "debug",
        message: "debug for admin",
      });
      await wait();

      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]![0]!.event).toBe("run_log");
      expect(eventData(send.mock.calls[0]![0]!, "run_log").level).toBe("debug");
    });

    it("filters logs by runId when set", async () => {
      const send = mock((_e: RealtimeEvent) => {});
      const id = "sub-log-exec-filter";
      trackSubscriber(id);

      addSubscriber({
        id,
        filter: { readAll: true, orgId: "org-lef", spaceId: "space-lef", runId: "target-log-exec" },
        send,
      });

      // Non-matching run_id.
      await pgNotify("run_log_insert", {
        org_id: "org-lef",
        space_id: "space-lef",
        run_id: "other-exec",
        level: "info",
        message: "wrong exec",
      });
      await wait();
      expect(send).not.toHaveBeenCalled();

      // Matching run_id.
      await pgNotify("run_log_insert", {
        org_id: "org-lef",
        space_id: "space-lef",
        run_id: "target-log-exec",
        level: "info",
        message: "right exec",
      });
      await wait();
      expect(send).toHaveBeenCalledTimes(1);
    });

    it("subscriber without isAdmin defaults to filtering debug logs", async () => {
      const send = mock((_e: RealtimeEvent) => {});
      const id = "sub-default-admin";
      trackSubscriber(id);

      // isAdmin omitted (undefined) — should behave as non-admin.
      addSubscriber({
        id,
        filter: { readAll: true, orgId: "org-default", spaceId: "space-default" },
        send,
      });

      await pgNotify("run_log_insert", {
        org_id: "org-default",
        space_id: "space-default",
        run_id: "exec-d",
        level: "debug",
        message: "debug hidden",
      });
      await wait();
      expect(send).not.toHaveBeenCalled();

      await pgNotify("run_log_insert", {
        org_id: "org-default",
        space_id: "space-default",
        run_id: "exec-d",
        level: "warn",
        message: "warn visible",
      });
      await wait();
      expect(send).toHaveBeenCalledTimes(1);
    });
  });

  // ── run_metric dispatching ───────────────────────────────

  describe("run_metric", () => {
    it("dispatches to subscriber matching orgId, spaceId, and runId", async () => {
      const send = mock((_e: RealtimeEvent) => {});
      const id = "sub-metric-match";
      trackSubscriber(id);
      addSubscriber({
        id,
        filter: {
          readAll: true,
          orgId: "org-m",
          spaceId: "space-m",
          runId: "exec-m",
          isAdmin: true,
        },
        send,
      });

      await pgNotify("run_metric", {
        org_id: "org-m",
        space_id: "space-m",
        run_id: "exec-m",
        package_id: "@scope/agent",
        token_usage: { input_tokens: 10, output_tokens: 5 },
        cost_so_far: 0.0042,
      });
      await wait();

      expect(send).toHaveBeenCalledTimes(1);
      const call = send.mock.calls[0]![0]!;
      expect(call.event).toBe("run_metric");
      expect(eventData(call, "run_metric")).toEqual({
        orgId: "org-m",
        spaceId: "space-m",
        runId: "exec-m",
        packageId: "@scope/agent",
        tokenUsage: { input_tokens: 10, output_tokens: 5 },
        costSoFar: 0.0042,
        costPricingStatus: null,
      });
    });

    it("filters by runId", async () => {
      const send = mock((_e: RealtimeEvent) => {});
      const id = "sub-metric-run-filter";
      trackSubscriber(id);
      addSubscriber({
        id,
        filter: {
          readAll: true,
          orgId: "org-mr",
          spaceId: "space-mr",
          runId: "target",
          isAdmin: true,
        },
        send,
      });

      await pgNotify("run_metric", {
        org_id: "org-mr",
        space_id: "space-mr",
        run_id: "other",
        package_id: "@scope/agent",
        token_usage: null,
        cost_so_far: 0,
      });
      await wait();
      expect(send).not.toHaveBeenCalled();

      await pgNotify("run_metric", {
        org_id: "org-mr",
        space_id: "space-mr",
        run_id: "target",
        package_id: "@scope/agent",
        token_usage: null,
        cost_so_far: 0,
      });
      await wait();
      expect(send).toHaveBeenCalledTimes(1);
    });

    it("filters by packageId for agent-scoped streams", async () => {
      const send = mock((_e: RealtimeEvent) => {});
      const id = "sub-metric-pkg-filter";
      trackSubscriber(id);
      addSubscriber({
        id,
        filter: {
          readAll: true,
          orgId: "org-mp",
          spaceId: "space-mp",
          packageId: "@scope/want",
          isAdmin: true,
        },
        send,
      });

      await pgNotify("run_metric", {
        org_id: "org-mp",
        space_id: "space-mp",
        run_id: "rA",
        package_id: "@scope/skip",
        token_usage: null,
        cost_so_far: 0,
      });
      await wait();
      expect(send).not.toHaveBeenCalled();

      await pgNotify("run_metric", {
        org_id: "org-mp",
        space_id: "space-mp",
        run_id: "rB",
        package_id: "@scope/want",
        token_usage: null,
        cost_so_far: 0,
      });
      await wait();
      expect(send).toHaveBeenCalledTimes(1);
    });

    it("does not leak across orgs", async () => {
      const sendA = mock((_e: RealtimeEvent) => {});
      const sendB = mock((_e: RealtimeEvent) => {});
      trackSubscriber("sub-metric-orgA");
      trackSubscriber("sub-metric-orgB");
      addSubscriber({
        id: "sub-metric-orgA",
        filter: { readAll: true, orgId: "org-A", spaceId: "space-A", isAdmin: true },
        send: sendA,
      });
      addSubscriber({
        id: "sub-metric-orgB",
        filter: { readAll: true, orgId: "org-B", spaceId: "space-B", isAdmin: true },
        send: sendB,
      });

      await pgNotify("run_metric", {
        org_id: "org-A",
        space_id: "space-A",
        run_id: "x",
        package_id: "@scope/p",
        token_usage: null,
        cost_so_far: 0,
      });
      await wait();
      expect(sendA).toHaveBeenCalledTimes(1);
      expect(sendB).not.toHaveBeenCalled();
    });
  });

  // ── run-read gate (runs:read vs runs:read-all) ──────────────
  //
  // The three run channels carry the same rule the REST run routes apply,
  // frame by frame instead of row by row: `readAll` is the whole space,
  // otherwise a principal receives only the runs it launched. The fixture is
  // one frame per attribution — the subscriber's own, a colleague's, an
  // end-user's and an actor-less one — because a gate that is right for the
  // first pair and wrong for the rest is the failure this pins.

  describe("run-read gate", () => {
    const SCOPE = { orgId: "org-vis", spaceId: "space-vis" };

    /** Fire one frame per attribution on `channel` and report which arrived. */
    async function framesFor(
      filter: Parameters<typeof addSubscriber>[0]["filter"],
      channel: "run_update" | "run_log_insert" | "run_metric",
    ): Promise<string[]> {
      const received: string[] = [];
      const id = `sub-vis-${channel}-${crypto.randomUUID().slice(0, 8)}`;
      trackSubscriber(id);
      addSubscriber({
        id,
        filter,
        send: (evt) => {
          const data = evt.data as { message?: string; error?: string; runId?: string };
          received.push(data.message ?? data.error ?? data.runId ?? "");
        },
      });

      const actors = [
        { label: "mine", user_id: "usr-mine", end_user_id: null },
        { label: "colleague", user_id: "usr-other", end_user_id: null },
        { label: "end-user", user_id: null, end_user_id: "eu-mine" },
        { label: "actor-less", user_id: null, end_user_id: null },
      ];
      for (const actor of actors) {
        const common = { org_id: SCOPE.orgId, space_id: SCOPE.spaceId, ...actor };
        if (channel === "run_update") {
          await pgNotify("run_update", {
            ...common,
            id: `run-${actor.label}`,
            status: "running",
            // The label rides in a payload field the frame keeps, so the
            // assertion names the attribution rather than an index.
            error: actor.label,
          });
        } else if (channel === "run_log_insert") {
          await pgNotify("run_log_insert", {
            ...common,
            run_id: `run-${actor.label}`,
            level: "info",
            message: actor.label,
          });
        } else {
          await pgNotify("run_metric", {
            ...common,
            run_id: actor.label,
            package_id: "@scope/p",
            token_usage: null,
            cost_so_far: 0,
          });
        }
      }
      await wait();
      removeSubscriber(id);
      return received;
    }

    it("gives a member without runs:read-all only its own runs, on all three channels", async () => {
      const filter = { ...SCOPE, isAdmin: true, userId: "usr-mine", readAll: false };
      expect(await framesFor(filter, "run_update")).toEqual(["mine"]);
      expect(await framesFor(filter, "run_log_insert")).toEqual(["mine"]);
      expect(await framesFor(filter, "run_metric")).toEqual(["mine"]);
    });

    it("gives a member holding runs:read-all every run in the space", async () => {
      const filter = { ...SCOPE, isAdmin: true, userId: "usr-mine", readAll: true };
      expect(await framesFor(filter, "run_update")).toEqual([
        "mine",
        "colleague",
        "end-user",
        "actor-less",
      ]);
      expect(await framesFor(filter, "run_log_insert")).toEqual([
        "mine",
        "colleague",
        "end-user",
        "actor-less",
      ]);
      expect(await framesFor(filter, "run_metric")).toEqual([
        "mine",
        "colleague",
        "end-user",
        "actor-less",
      ]);
    });

    it("gives an end-user its own run's logs and metrics, not only its status", async () => {
      // All three payloads carry the run's actor, so one rule gates the three
      // channels: an end-user subscriber receives its own run's frames on each.
      const filter = { ...SCOPE, isAdmin: true, endUserId: "eu-mine", readAll: false };
      expect(await framesFor(filter, "run_update")).toEqual(["end-user"]);
      expect(await framesFor(filter, "run_log_insert")).toEqual(["end-user"]);
      expect(await framesFor(filter, "run_metric")).toEqual(["end-user"]);
    });
  });

  // ── channel subscription filter ─────────────────────────────
  //
  // A subscriber may declare the channels it consumes. The global dashboard
  // stream reads three of the five, so without this the server serialized the
  // entire `run_log` firehose into a stream that threw every frame away.
  // Declaring nothing must keep the historical "receive everything" behaviour
  // so no existing client (CLI, SDK, integrator) loses frames.

  describe("channel filter", () => {
    it("a subscriber declaring only run_update receives no run_log frames", async () => {
      const send = mock((_e: RealtimeEvent) => {});
      const id = "sub-channels-runupdate";
      trackSubscriber(id);

      addSubscriber({
        id,
        filter: {
          readAll: true,
          orgId: "org-ch",
          spaceId: "space-ch",
          isAdmin: true,
          channels: new Set(["run_update"]),
        },
        send,
      });

      await pgNotify("run_log_insert", {
        org_id: "org-ch",
        space_id: "space-ch",
        run_id: "exec-ch",
        level: "info",
        message: "should not be delivered",
      });
      await wait();
      expect(send).not.toHaveBeenCalled();

      // The declared channel still flows — this is a filter, not a mute.
      await pgNotify("run_update", {
        org_id: "org-ch",
        space_id: "space-ch",
        id: "exec-ch",
        status: "running",
      });
      await wait();
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]![0]!.event).toBe("run_update");
    });

    it("a subscriber declaring NO channels receives every channel (backward compatible)", async () => {
      const send = mock((_e: RealtimeEvent) => {});
      const id = "sub-channels-none-declared";
      trackSubscriber(id);

      addSubscriber({
        id,
        filter: { readAll: true, orgId: "org-ch2", spaceId: "space-ch2", isAdmin: true },
        send,
      });

      await pgNotify("run_update", {
        org_id: "org-ch2",
        space_id: "space-ch2",
        id: "exec-ch2",
        status: "running",
      });
      await wait();
      await pgNotify("run_log_insert", {
        org_id: "org-ch2",
        space_id: "space-ch2",
        run_id: "exec-ch2",
        level: "info",
        message: "still delivered",
      });
      await wait();
      await pgNotify("run_metric", {
        org_id: "org-ch2",
        space_id: "space-ch2",
        run_id: "exec-ch2",
        package_id: "pkg-ch2",
      });
      await wait();

      const received = send.mock.calls.map((c) => c[0]!.event);
      expect(received).toContain("run_update");
      expect(received).toContain("run_log");
      expect(received).toContain("run_metric");
    });

    it("filtering one subscriber does not starve another on the same channel", async () => {
      const filtered = mock((_e: RealtimeEvent) => {});
      const unfiltered = mock((_e: RealtimeEvent) => {});
      trackSubscriber("sub-ch-filtered");
      trackSubscriber("sub-ch-unfiltered");

      addSubscriber({
        id: "sub-ch-filtered",
        filter: {
          readAll: true,
          orgId: "org-ch3",
          spaceId: "space-ch3",
          isAdmin: true,
          channels: new Set(["run_update"]),
        },
        send: filtered,
      });
      addSubscriber({
        id: "sub-ch-unfiltered",
        filter: { readAll: true, orgId: "org-ch3", spaceId: "space-ch3", isAdmin: true },
        send: unfiltered,
      });

      await pgNotify("run_log_insert", {
        org_id: "org-ch3",
        space_id: "space-ch3",
        run_id: "exec-ch3",
        level: "info",
        message: "one wants it, one does not",
      });
      await wait();

      expect(filtered).not.toHaveBeenCalled();
      expect(unfiltered).toHaveBeenCalledTimes(1);
    });
  });

  // ── initRealtime idempotency ────────────────────────────────

  describe("initRealtime idempotency", () => {
    /** A fresh installation state, so an injected failure never touches the real fan-out. */
    function freshState() {
      return { promise: null, installed: new Set<string>() };
    }

    it("retries only the channels whose listen failed", async () => {
      const seen: string[] = [];
      const state = freshState();
      const failOnMetric = async (channel: string) => {
        seen.push(channel);
        if (channel === "run_metric") throw new Error("listen refused");
      };

      await expect(initRealtime(failOnMetric, state)).rejects.toThrow("listen refused");
      expect(seen).toEqual(["run_update", "run_log_insert", "run_metric"]);

      seen.length = 0;
      await initRealtime(async (channel: string) => {
        seen.push(channel);
      }, state);
      // The two channels that resolved are NOT listened to again — a second
      // handler on the same channel would double every frame.
      expect(seen).toEqual([
        "run_metric",
        "connection_update",
        "chat_session_update",
        "resource_change",
        "membership_change",
        "request_done",
        "authz_change",
        "credential_revoked",
      ]);
    });

    it("listens on each channel exactly once under concurrent callers", async () => {
      const seen: string[] = [];
      const state = freshState();
      const slowListen = async (channel: string) => {
        seen.push(channel);
        await Bun.sleep(5);
      };

      await Promise.all([initRealtime(slowListen, state), initRealtime(slowListen, state)]);

      expect(seen).toEqual([
        "run_update",
        "run_log_insert",
        "run_metric",
        "connection_update",
        "chat_session_update",
        "resource_change",
        "membership_change",
        "request_done",
        "authz_change",
        "credential_revoked",
      ]);
    });

    it("calling initRealtime multiple times does not duplicate listeners", async () => {
      // initRealtime was already called in beforeAll. Call it again.
      await initRealtime();
      await initRealtime();

      const send = mock((_e: RealtimeEvent) => {});
      const id = "sub-idempotent";
      trackSubscriber(id);

      addSubscriber({
        id,
        filter: { readAll: true, orgId: "org-idem", spaceId: "space-idem" },
        send,
      });

      await pgNotify("run_update", {
        org_id: "org-idem",
        space_id: "space-idem",
        id: "exec-idem",
        status: "running",
      });
      await wait();

      // Should receive exactly one event, not duplicates.
      expect(send).toHaveBeenCalledTimes(1);
    });
  });
  // ── streams: ended when the authority they were opened with may have changed ──

  describe("stream closing", () => {
    const ORG = "org-authz-test";

    /**
     * A stream whose authorization began now; `open()` registers it, as the route does once its
     * reads are done. `orgId: null` is a change feed.
     */
    function stream(identity: Partial<StreamIdentity> = {}) {
      const id = `stream-${crypto.randomUUID()}`;
      trackSubscriber(id);
      const close = mock(() => {});
      const auth = beginStreamAuthorization();
      const full: StreamIdentity = {
        userId: "user-a",
        orgId: ORG,
        credential: { kind: "session", id: `sess-${id}` },
        ...identity,
      };
      return {
        close,
        credentialId: full.credential.id,
        open: () => {
          if (!auth.open(id, full, close)) close();
        },
        abandon: () => auth.abandon(),
      };
    }

    it("closes at open a stream whose grants changed while they were read", async () => {
      const ended = stream({ userId: "user-a" });
      const untouched = stream({ userId: "user-b" });
      await pgNotify("authz_change", { org_id: ORG, user_ids: ["user-a"] });
      await wait();
      ended.open();
      untouched.open();
      expect(ended.close).toHaveBeenCalledTimes(1);
      expect(untouched.close).not.toHaveBeenCalled();
    });

    it("ends the user's space and organization streams in the org on authz_change, never a change feed", async () => {
      const named = stream({ userId: "user-a" });
      const otherUser = stream({ userId: "user-b" });
      const otherOrg = stream({ userId: "user-a", orgId: "org-other" });
      const feed = stream({ userId: "user-a", orgId: null });
      for (const s of [named, otherUser, otherOrg, feed]) s.open();
      await pgNotify("authz_change", { org_id: ORG, user_ids: ["user-a"] });
      await wait();
      expect(named.close).toHaveBeenCalledTimes(1);
      expect(otherUser.close).not.toHaveBeenCalled();
      expect(otherOrg.close).not.toHaveBeenCalled();
      expect(feed.close).not.toHaveBeenCalled();

      await pgNotify("authz_change", { org_id: ORG, user_ids: null });
      await wait();
      expect(otherUser.close).toHaveBeenCalledTimes(1);
      expect(otherOrg.close).not.toHaveBeenCalled();
    });

    it("ends the user's streams in the org on any membership change", async () => {
      const removed = stream({ userId: "user-a" });
      const roleChanged = stream({ userId: "user-b" });
      const elsewhere = stream({ userId: "user-a", orgId: "org-other" });
      for (const s of [removed, roleChanged, elsewhere]) s.open();
      await pgNotify("membership_change", { user_id: "user-a", org_id: ORG, op: "removed" });
      await pgNotify("membership_change", { user_id: "user-b", org_id: ORG, op: "role_changed" });
      await wait();
      expect(removed.close).toHaveBeenCalledTimes(1);
      expect(roleChanged.close).toHaveBeenCalledTimes(1);
      expect(elsewhere.close).not.toHaveBeenCalled();
    });

    it("ends every stream opened with a revoked credential, change feeds included", async () => {
      const key = stream({ credential: { kind: "api_key", id: "key-1" } });
      const sameIdOtherKind = stream({ credential: { kind: "session", id: "key-1" } });
      const feed = stream({ orgId: null, credential: { kind: "session", id: "sess-1" } });
      for (const s of [key, sameIdOtherKind, feed]) s.open();
      await pgNotify("credential_revoked", { kind: "api_key", ids: ["key-1"] });
      await pgNotify("credential_revoked", { kind: "session", ids: ["sess-1", "sess-2"] });
      await wait();
      expect(key.close).toHaveBeenCalledTimes(1);
      expect(sameIdOtherKind.close).not.toHaveBeenCalled();
      expect(feed.close).toHaveBeenCalledTimes(1);
    });

    it("keeps no signal for an abandoned authorization", async () => {
      const abandoned = stream({ userId: "user-a" });
      abandoned.abandon();
      await pgNotify("authz_change", { org_id: ORG, user_ids: ["user-a"] });
      await wait();
      const later = stream({ userId: "user-a" });
      later.open();
      expect(later.close).not.toHaveBeenCalled();
    });

    it("never ends an in-process subscriber (run-wait)", async () => {
      const send = mock((_e: RealtimeEvent) => {});
      const id = `waker-${crypto.randomUUID()}`;
      trackSubscriber(id);
      addSubscriber({ id, filter: { readAll: true, orgId: ORG, spaceId: "space-w" }, send });
      await pgNotify("authz_change", { org_id: ORG, user_ids: null });
      await db.execute(sql`SELECT pg_notify('authz_change', 'not json')`);
      await wait();
      await pgNotify("run_update", {
        org_id: ORG,
        space_id: "space-w",
        id: "run-w",
        status: "running",
      });
      await wait();
      expect(send).toHaveBeenCalledTimes(1);
    });

    for (const channel of ["authz_change", "membership_change", "credential_revoked"]) {
      it(`closes every stream, any org, on an unreadable ${channel}`, async () => {
        const here = stream();
        const elsewhere = stream({ orgId: "org-other" });
        const feed = stream({ orgId: null });
        for (const s of [here, elsewhere, feed]) s.open();
        await db.execute(sql`SELECT pg_notify(${channel}, '{"org_id": 42}')`);
        await db.execute(sql`SELECT pg_notify(${channel}, 'not json')`);
        await wait();
        expect(here.close).toHaveBeenCalledTimes(1);
        expect(elsewhere.close).toHaveBeenCalledTimes(1);
        expect(feed.close).toHaveBeenCalledTimes(1);
      });
    }

    it("closes every stream when any channel re-subscribes: a frame may have been lost", async () => {
      const resubscribe = new Map<string, () => void>();
      const channels: string[] = [];
      await initRealtime(
        async (channel: string, _handler: unknown, onResubscribe?: () => void) => {
          channels.push(channel);
          if (onResubscribe) resubscribe.set(channel, onResubscribe);
        },
        { promise: null, installed: new Set<string>() },
      );
      expect([...resubscribe.keys()]).toEqual(channels);

      for (const channel of resubscribe.keys()) {
        const here = stream();
        const elsewhere = stream({ orgId: "org-other" });
        const feed = stream({ orgId: null });
        for (const s of [here, elsewhere, feed]) s.open();
        resubscribe.get(channel)!();
        expect(here.close).toHaveBeenCalledTimes(1);
        expect(elsewhere.close).toHaveBeenCalledTimes(1);
        expect(feed.close).toHaveBeenCalledTimes(1);
      }
    });
  });
});
