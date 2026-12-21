// SPDX-License-Identifier: Apache-2.0

/**
 * The change feed: `GET /api/realtime/changes`, the `resource_change` / `request_done` fan-out of
 * `services/realtime.ts`, and the `request_done` middleware (`middleware/request-done.ts`).
 *
 *   1. fan-out — a frame reaches the change feeds of its org's members (as of connect), only its
 *      audience when it names one, never another org; `request_done` reaches its user alone.
 *   2. ordering — on one stream, a session mutation's `resource_change` frames arrive before its
 *      `request_done`, which names the response's `Request-Id`.
 *   3. echo header — `Appstrate-Echo: request_done` iff the frame was sent: session mutations
 *      below 400 only.
 *   4. auth — cookie session only.
 *
 * The trigger half (which frames a write emits) is `services/resource-change-trigger.test.ts`.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, mock } from "bun:test";
import { and, eq } from "drizzle-orm";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  addOrgMember,
  authHeaders,
  createTestContext,
  createTestOrg,
  createTestUser,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import { seedApiKey, seedPackage } from "../../helpers/seed.ts";
import {
  localIntegrationManifest,
  httpHeaderDelivery,
} from "../../helpers/integration-manifests.ts";
import { encryptCredentialEnvelope } from "@appstrate/connect";
import { collectSSEEvents, pgNotify } from "../../helpers/sse.ts";
import { dropNotifyTriggers } from "../../helpers/notify-triggers.ts";
import {
  addLoadingChangeSubscriber,
  handleMembershipChange,
  initRealtime,
  removeSubscriber,
  type ChangeFeedEvent,
} from "../../../src/services/realtime.ts";
import { createNotifyTriggers } from "@appstrate/db/notify";
import { integrationConnections, notifications, organizationMembers } from "@appstrate/db/schema";

const app = getTestApp();
const wait = (ms = 150) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Positive paths poll for delivery; negative ones keep a fixed grace window. */
async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !predicate()) await wait(10);
}

function changeFeed(cookie: string, extra: Record<string, string> = {}, query = "") {
  return app.request(`/api/realtime/changes${query}`, {
    headers: { Cookie: cookie, Accept: "text/event-stream", ...extra },
  });
}

describe("realtime change feed", () => {
  let ctx: TestContext;
  let other: TestContext;

  beforeAll(async () => {
    await createNotifyTriggers(db);
    await initRealtime();
  });

  afterAll(async () => {
    await dropNotifyTriggers();
  });

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "feedorg" });
    other = await createTestContext({ orgSlug: "feedorg-other" });
  });

  async function seedNotification(
    recipientId: string,
    recipientType: "user" | "end_user" = "user",
  ) {
    const [row] = await db
      .insert(notifications)
      .values({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        recipientType,
        recipientId,
        type: "run_failed",
      })
      .returning({ id: notifications.id });
    return row!.id;
  }

  // ── 1. fan-out ─────────────────────────────────────────────────────────

  describe("fan-out", () => {
    const subscribed: string[] = [];
    afterEach(() => {
      for (const id of subscribed.splice(0)) removeSubscriber(id);
    });

    async function subscribe(userId: string, orgIds: string[]) {
      const send = mock((_evt: ChangeFeedEvent) => {});
      const id = `test-changes-${crypto.randomUUID()}`;
      subscribed.push(id);
      await addLoadingChangeSubscriber({ id, userId, send }, async () => orgIds);
      return send;
    }

    const frame = (overrides: Record<string, unknown>) => ({
      type: "connection",
      operation: "UPDATE",
      org_id: ctx.orgId,
      ids: ["c1"],
      user_ids: null,
      ...overrides,
    });

    it("delivers a frame to every member of its org, without its routing", async () => {
      const member = await subscribe(ctx.user.id, [ctx.orgId]);
      const stranger = await subscribe(other.user.id, [other.orgId]);

      await pgNotify("resource_change", frame({}));
      await waitFor(() => member.mock.calls.length > 0);
      await wait();

      expect(member.mock.calls.map(([evt]) => evt)).toEqual([
        {
          event: "resource_change",
          data: { type: "connection", orgId: ctx.orgId, operation: "UPDATE", ids: ["c1"] },
        },
      ]);
      expect(stranger).not.toHaveBeenCalled();
    });

    it("delivers an audience frame to the users it names alone", async () => {
      const second = await createTestUser();
      await addOrgMember(ctx.orgId, second.id);
      const addressee = await subscribe(ctx.user.id, [ctx.orgId]);
      const colleague = await subscribe(second.id, [ctx.orgId]);

      await pgNotify(
        "resource_change",
        frame({ type: "notification", operation: "INSERT", ids: ["n1"], user_ids: [ctx.user.id] }),
      );
      await waitFor(() => addressee.mock.calls.length > 0);
      await wait();

      expect(addressee).toHaveBeenCalledTimes(1);
      expect(colleague).not.toHaveBeenCalled();
    });

    it("sends request_done to its user alone", async () => {
      const own = await subscribe(ctx.user.id, [ctx.orgId]);
      const colleague = await subscribe(other.user.id, [ctx.orgId]);

      await pgNotify("request_done", { request_id: "req_x", user_id: ctx.user.id });
      await waitFor(() => own.mock.calls.length > 0);
      await wait();

      expect(own.mock.calls.map(([evt]) => evt)).toEqual([
        { event: "request_done", data: { requestId: "req_x" } },
      ]);
      expect(colleague).not.toHaveBeenCalled();
    });

    it("drops a payload that fails validation", async () => {
      const member = await subscribe(ctx.user.id, [ctx.orgId]);
      await pgNotify("resource_change", frame({ type: "not-a-resource" }));
      await pgNotify("request_done", { request_id: "req_y" });
      await wait();
      expect(member).not.toHaveBeenCalled();
    });

    it("reaches the orgs the user belongs to, never another org", async () => {
      const res = await changeFeed(ctx.cookie);
      expect(res.status).toBe(200);
      await wait();
      await pgNotify("resource_change", frame({ org_id: other.orgId, ids: ["foreign"] }));
      await pgNotify("resource_change", frame({ ids: ["own"] }));

      const events = await collectSSEEvents(res.body!, 1, { ignoreEvents: ["ping"] });
      expect(events.map((e) => [e.event, JSON.parse(e.data)])).toEqual([
        [
          "resource_change",
          { type: "connection", orgId: ctx.orgId, operation: "UPDATE", ids: ["own"] },
        ],
      ]);
    });
  });

  // ── 1b. audience, memberships ──────────────────────────────────────────

  describe("connection audience and live memberships", () => {
    const subscribed: string[] = [];
    afterEach(() => {
      for (const id of subscribed.splice(0)) removeSubscriber(id);
    });

    async function listen(userId: string, orgIds: string[]) {
      const send = mock((_evt: ChangeFeedEvent) => {});
      const id = `test-changes-${crypto.randomUUID()}`;
      subscribed.push(id);
      await addLoadingChangeSubscriber({ id, userId, send }, async () => orgIds);
      return send;
    }

    const INTEG = "@feedorg/svc";

    async function seedConnection(ownerId: string): Promise<string> {
      await seedPackage({
        id: INTEG,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        type: "integration",
        source: "local",
        draftManifest: localIntegrationManifest({
          name: INTEG,
          version: "1.0.0",
          auths: {
            primary: {
              type: "api_key",
              authorizedUris: ["https://api.example.com/**"],
              credentialFields: ["api_key"],
              delivery: httpHeaderDelivery({ name: "Authorization", field: "api_key" }),
            },
          },
        }),
      });
      const [row] = await db
        .insert(integrationConnections)
        .values({
          integrationId: INTEG,
          authKey: "primary",
          accountId: "acct",
          label: "acct",
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          userId: ownerId,
          credentialsEncrypted: encryptCredentialEnvelope({ outputs: { api_key: "v1" } }),
          scopesGranted: [],
        })
        .returning({ id: integrationConnections.id });
      return row!.id;
    }

    it("sends a connection frame to its owner alone, not to a member or a guest", async () => {
      const member = await memberContext(ctx, "member");
      const guest = await memberContext(ctx, "guest");
      const owner = await listen(ctx.user.id, [ctx.orgId]);
      const asMember = await listen(member.user.id, [ctx.orgId]);
      const asGuest = await listen(guest.user.id, [ctx.orgId]);

      const id = await seedConnection(ctx.user.id);
      await waitFor(() => owner.mock.calls.length > 0);
      await wait();

      expect(owner.mock.calls.map(([evt]) => evt)).toEqual([
        {
          event: "resource_change",
          data: { type: "connection", orgId: ctx.orgId, operation: "INSERT", ids: [id] },
        },
      ]);
      expect(asMember).not.toHaveBeenCalled();
      expect(asGuest).not.toHaveBeenCalled();
    });

    it("stops a removed member's feed from receiving the org's frames, without reconnecting", async () => {
      const member = await memberContext(ctx, "member");
      const feed = await listen(member.user.id, [ctx.orgId]);

      await seedNotification(member.user.id);
      await waitFor(() => feed.mock.calls.length > 0);
      expect(feed).toHaveBeenCalledTimes(1);

      await db
        .delete(organizationMembers)
        .where(
          and(
            eq(organizationMembers.orgId, ctx.orgId),
            eq(organizationMembers.userId, member.user.id),
          ),
        );
      await wait();
      await seedNotification(member.user.id);
      await wait();
      expect(feed).toHaveBeenCalledTimes(1);
    });

    it("follows an organization created after the stream opened, before request_done", async () => {
      const founder = await createTestUser();
      const stream = await changeFeed(founder.cookie);
      expect(stream.status).toBe(200);
      const reader = stream.body!.getReader();
      // The first frame (a ping) is written once the memberships are read: none yet.
      const head = await reader.read();
      expect(new TextDecoder().decode(head.value)).toContain("event: ping");
      reader.releaseLock();

      const { org, defaultSpaceId } = await createTestOrg(founder.id, { slug: "founded" });
      const [row] = await db
        .insert(notifications)
        .values({
          orgId: org.id,
          spaceId: defaultSpaceId,
          recipientType: "user",
          recipientId: founder.id,
          type: "run_failed",
        })
        .returning({ id: notifications.id });
      const founderCtx: TestContext = {
        user: { id: founder.id, email: founder.email, name: founder.name },
        org,
        cookie: founder.cookie,
        orgId: org.id,
        defaultSpaceId,
      };
      const res = await app.request(`/api/notifications/${row!.id}/read`, {
        method: "PUT",
        headers: authHeaders(founderCtx),
      });
      expect(res.status).toBe(204);
      const requestId = res.headers.get("Request-Id");

      const events = await collectSSEEvents(stream.body!, 3, { ignoreEvents: ["ping"] });
      expect(events.map((e) => [e.event, JSON.parse(e.data)])).toEqual([
        [
          "resource_change",
          { type: "notification", orgId: org.id, operation: "INSERT", ids: [row!.id] },
        ],
        [
          "resource_change",
          { type: "notification", orgId: org.id, operation: "UPDATE", ids: [row!.id] },
        ],
        ["request_done", { requestId }],
      ]);
    });

    it("applies a membership event seen while the initial read runs, over the read", async () => {
      const added = crypto.randomUUID();
      const removed = crypto.randomUUID();
      const send = mock((_evt: ChangeFeedEvent) => {});
      const id = `test-changes-${crypto.randomUUID()}`;
      subscribed.push(id);
      const userId = "user-load-race";
      await addLoadingChangeSubscriber({ id, userId, send }, async () => {
        // Events delivered while the read is in flight: one org gained, one the read still lists lost.
        handleMembershipChange(JSON.stringify({ user_id: userId, org_id: added, op: "added" }));
        handleMembershipChange(JSON.stringify({ user_id: userId, org_id: removed, op: "removed" }));
        return [removed, "from-read"];
      });

      const notify = (orgId: string) =>
        pgNotify("resource_change", {
          type: "connection",
          operation: "UPDATE",
          org_id: orgId,
          ids: ["c"],
          user_ids: null,
        });
      await notify(added);
      await notify(removed);
      await notify("from-read");
      await waitFor(() => send.mock.calls.length >= 2);
      await wait();
      expect(
        send.mock.calls.map(([evt]) => (evt.event === "resource_change" ? evt.data.orgId : null)),
      ).toEqual([added, "from-read"]);
    });

    it("holds the frames sent while the initial read runs, then sends them in order", async () => {
      const member = crypto.randomUUID();
      const outsider = crypto.randomUUID();
      const send = mock((_evt: ChangeFeedEvent) => {});
      const id = `test-changes-${crypto.randomUUID()}`;
      subscribed.push(id);
      const userId = "user-load-hold";
      const frame = (orgId: string) =>
        pgNotify("resource_change", {
          type: "notification",
          operation: "INSERT",
          org_id: orgId,
          ids: ["n"],
          user_ids: [userId],
        });
      await addLoadingChangeSubscriber({ id, userId, send }, async () => {
        // A write made while the read runs: its frame, then its closing.
        await frame(member);
        await frame(outsider);
        await pgNotify("request_done", { request_id: "req_held", user_id: userId });
        await wait();
        expect(send).not.toHaveBeenCalled();
        return [member];
      });
      expect(send.mock.calls.map(([evt]) => evt.event)).toEqual([
        "resource_change",
        "request_done",
      ]);
      const [first] = send.mock.calls[0]!;
      expect(first.event === "resource_change" && first.data.orgId).toBe(member);
    });
  });

  // ── 2. ordering + 3. echo header ───────────────────────────────────────

  describe("request_done", () => {
    it("follows the resource_change frames of the same request, on the same stream", async () => {
      const id = await seedNotification(ctx.user.id);
      await wait();
      const stream = await changeFeed(ctx.cookie);
      expect(stream.status).toBe(200);
      await wait();

      const res = await app.request(`/api/notifications/${id}/read`, {
        method: "PUT",
        headers: authHeaders(ctx),
      });
      expect(res.status).toBe(204);
      expect(res.headers.get("Appstrate-Echo")).toBe("request_done");
      const requestId = res.headers.get("Request-Id");

      const events = await collectSSEEvents(stream.body!, 2, { ignoreEvents: ["ping"] });
      expect(events.map((e) => [e.event, JSON.parse(e.data)])).toEqual([
        [
          "resource_change",
          { type: "notification", orgId: ctx.orgId, operation: "UPDATE", ids: [id] },
        ],
        ["request_done", { requestId }],
      ]);
    });

    it("is announced for a session mutation below 400 only", async () => {
      const id = await seedNotification(ctx.user.id);
      const announced: string[] = [];
      const send = (evt: ChangeFeedEvent) => {
        if (evt.event === "request_done") announced.push(evt.data.requestId);
      };
      const subId = `test-changes-${crypto.randomUUID()}`;
      await addLoadingChangeSubscriber({ id: subId, userId: ctx.user.id, send }, async () => [
        ctx.orgId,
      ]);
      try {
        // A read.
        const read = await app.request(`/api/notifications/${id}`, { headers: authHeaders(ctx) });
        expect(read.status).toBe(200);
        // A refusal.
        const refused = await app.request(`/api/notifications/${crypto.randomUUID()}/read`, {
          method: "PUT",
          headers: authHeaders(ctx),
        });
        expect(refused.status).toBe(404);
        // An API key, even on a mutation it may make.
        const key = await seedApiKey({
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          createdBy: ctx.user.id,
          scopes: ["runs:read"],
        });
        const viaKey = await app.request("/api/notifications/read-all", {
          method: "PUT",
          headers: { Authorization: `Bearer ${key.rawKey}` },
        });
        expect(viaKey.status).toBe(200);
        // The session mutation, last: its frame is the only one, so the others sent none.
        const done = await app.request(`/api/notifications/${id}/read`, {
          method: "PUT",
          headers: authHeaders(ctx),
        });
        expect(done.status).toBe(204);

        for (const res of [read, refused, viaKey]) {
          expect(res.headers.get("Appstrate-Echo")).toBeNull();
        }
        expect(done.headers.get("Appstrate-Echo")).toBe("request_done");
        await waitFor(() => announced.length > 0);
        await wait();
        expect(announced).toEqual([done.headers.get("Request-Id")!]);
      } finally {
        removeSubscriber(subId);
      }
    });

    it("exposes the echo header to cross-origin readers", async () => {
      const res = await app.request("/api/notifications/read-all", {
        method: "PUT",
        headers: { ...authHeaders(ctx), Origin: "https://elsewhere.example" },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("Access-Control-Expose-Headers")?.toLowerCase()).toContain(
        "appstrate-echo",
      );
    });
  });

  // ── 4. auth ────────────────────────────────────────────────────────────

  describe("GET /api/realtime/changes auth", () => {
    it("refuses a missing session", async () => {
      const res = await app.request("/api/realtime/changes");
      expect(res.status).toBe(401);
    });

    it("refuses an API key, as a query token or a bearer, even beside a valid cookie", async () => {
      const key = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        scopes: ["runs:read", "integrations:read"],
      });
      const viaQuery = await app.request(`/api/realtime/changes?token=${key.rawKey}`);
      expect(viaQuery.status).toBe(401);
      const viaBearer = await changeFeed(ctx.cookie, { Authorization: `Bearer ${key.rawKey}` });
      expect(viaBearer.status).toBe(401);
    });

    it("refuses a role preview", async () => {
      const viaQuery = await changeFeed(ctx.cookie, {}, "?view_as=role:member");
      expect(viaQuery.status).toBe(400);
      const viaHeader = await changeFeed(ctx.cookie, { "X-View-As": "role:member" });
      expect(viaHeader.status).toBe(400);
    });

    it("opens a stream for a session, starting with a ping", async () => {
      const res = await changeFeed(ctx.cookie);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      const [first] = await collectSSEEvents(res.body!, 1);
      expect(first!.event).toBe("ping");
    });
  });
});
