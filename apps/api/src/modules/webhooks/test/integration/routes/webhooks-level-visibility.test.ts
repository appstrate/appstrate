// SPDX-License-Identifier: Apache-2.0

/**
 * `GET /api/webhooks` spans both scoping levels — `?all=true` returns every
 * row in the org, and the default filter returns the org-level ones — behind
 * `requireAnyWebhookPermission("read")`, which admits a caller holding EITHER
 * `webhooks:read` or `org-webhooks:read`. Admission alone is not sufficient: a
 * principal holding the space half without the org half (a `builder`) would
 * otherwise read org-level webhooks it cannot administer. The route therefore
 * drops the rows whose level the caller cannot read.
 *
 * The caller is built from a stub auth strategy with a hand-set `permissions`
 * Set — the same technique
 * `apps/api/test/integration/middleware/module-auth-strategy.test.ts` uses.
 * Inventing a role instead would test the role table, not the route.
 *
 * That Set is the strategy's CEILING, not its grant (RBAC spec §4.2), so the
 * principal behind it has to hold at least everything each test names: the stub
 * therefore resolves an org `admin`, who holds both halves, and each test
 * narrows to the one combination it is probing.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { auditEvents, webhookDeliveries, webhooks } from "@appstrate/db/schema";
import { getTestApp } from "../../../../../../test/helpers/app.ts";
import { truncateAll } from "../../../../../../test/helpers/db.ts";
import {
  createTestContext,
  memberContext,
  authHeaders,
  type TestContext,
} from "../../../../../../test/helpers/auth.ts";
import { seedSpace } from "../../../../../../test/helpers/seed.ts";
import type { AppstrateModule, AuthStrategy } from "@appstrate/core/module";
import {
  setPermissionDenialHandler,
  type PermissionDenialContext,
} from "@appstrate/core/permissions";
import webhooksModule from "../../../index.ts";
import { initWebhookWorker, shutdownWebhookWorker } from "../../../service.ts";
import { seedWebhook } from "../../helpers/seed.ts";

let currentCtx: TestContext | null = null;

/**
 * `X-Test-Perms` carries the caller's permission Set verbatim, so each test
 * names the exact grant it is probing.
 *
 * It pins NO space: a `user` principal is the person by another transport, and
 * such a credential pins nothing — while `webhookScope` reads that pin (issue
 * #1313), so a stub that set one would be testing a space-confined caller. A
 * test that needs the SPACE half of the vocabulary sends `X-Space-Id`, which is
 * how a session enters a space on this module's routes (`enterCallerSpace`).
 */
const permsStrategy: AuthStrategy = {
  id: "webhook-perms-strategy",
  async authenticate({ headers }) {
    const raw = headers.get("x-test-perms");
    if (!raw) return null;
    if (!currentCtx) throw new Error("currentCtx not seeded — test setup bug");
    return {
      user: {
        id: currentCtx.user.id,
        email: currentCtx.user.email,
        name: currentCtx.user.name,
      },
      orgId: currentCtx.orgId,
      orgSlug: currentCtx.org.slug,
      orgRole: "admin",
      authMethod: "webhook-perms-strategy",
      principalKind: "user",
      permissions: raw.split(","),
    };
  },
};

const permsModule: AppstrateModule = {
  manifest: { id: "webhook-perms-stub", name: "Webhook Perms Stub", version: "1.0.0" },
  async init() {},
  authStrategies() {
    return [permsStrategy];
  },
};

const app = getTestApp({ modules: [webhooksModule, permsModule] });

describe("GET /api/webhooks — org-level rows need org-webhooks:read", () => {
  let orgWebhookId: string;
  let spaceWebhookId: string;

  beforeEach(async () => {
    await truncateAll();
    currentCtx = await createTestContext({ orgSlug: "levelvis" });

    // Seeded by the owner (who holds both halves) so the rows exist
    // independently of the permission being probed.
    const org = await app.request("/api/webhooks", {
      method: "POST",
      headers: { ...authHeaders(currentCtx), "Content-Type": "application/json" },
      body: JSON.stringify({
        level: "org",
        url: "https://example.com/org",
        events: ["run.success"],
      }),
    });
    expect(org.status).toBe(201);
    orgWebhookId = ((await org.json()) as { id: string }).id;

    const space = await app.request("/api/webhooks", {
      method: "POST",
      headers: { ...authHeaders(currentCtx), "Content-Type": "application/json" },
      body: JSON.stringify({
        level: "space",
        spaceId: currentCtx.defaultSpaceId,
        url: "https://example.com/space",
        events: ["run.success"],
      }),
    });
    expect(space.status).toBe(201);
    spaceWebhookId = ((await space.json()) as { id: string }).id;
  });

  // The stub handler is per-test; restore the platform default so a denial
  // audited by a later file is not swallowed by this one's array.
  afterEach(() => setPermissionDenialHandler(null));

  /** `webhooks:*` is space-level, so the caller enters a space to hold it. */
  const inDefaultSpace = (perms: string) => ({
    "X-Test-Perms": perms,
    "X-Space-Id": currentCtx!.defaultSpaceId,
  });

  async function listWith(perms: string): Promise<string[]> {
    const res = await app.request("/api/webhooks?all=true", {
      headers: inDefaultSpace(perms),
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: { id: string }[] }).data.map((w) => w.id);
  }

  it("?all=true needs the ORG half — a space-only reader cannot enumerate every space", async () => {
    // The filter below checks the LEVEL, not the space, so it could never stop
    // a space admin of A from reading space B's rows through `all=true`. The
    // cross-space view is the org half's, and nothing else.
    const res = await app.request("/api/webhooks?all=true", {
      headers: inDefaultSpace("webhooks:read"),
    });
    expect(res.status).toBe(403);
  });

  it("adding org-webhooks:read reveals both rows (control)", async () => {
    // The discriminating half: the same request, the same rows, one extra
    // permission. Without it the assertion above could pass because the org
    // row was never created or never listed.
    const ids = await listWith("webhooks:read,org-webhooks:read");
    expect(ids).toContain(spaceWebhookId);
    expect(ids).toContain(orgWebhookId);
  });

  it("the default (no ?all) listing is empty without org-webhooks:read", async () => {
    // The default filter returns ONLY org-level rows, so a space-half-only
    // caller legitimately sees nothing rather than another level's data.
    const res = await app.request("/api/webhooks", {
      headers: inDefaultSpace("webhooks:read"),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: unknown[] }).data).toEqual([]);
  });

  it("?spaceId= takes the permission from THAT space, not the caller's own", async () => {
    // A session names its space per request, so this asks about a space the
    // caller reaches only if their role there says so. `spaceViewer` is an org
    // `member` with an explicit role in the default space and none in `other`.
    const other = await seedSpace({ orgId: currentCtx!.orgId, visibility: "closed" });
    const reader = await memberContext(currentCtx!, "member", "admin");

    const ask = (ctx: TestContext, spaceId: string) =>
      app.request(`/api/webhooks?spaceId=${spaceId}`, { headers: authHeaders(ctx) });
    // Their own space: allowed.
    expect((await ask(reader, currentCtx!.defaultSpaceId)).status).toBe(200);
    // A space they hold no role in: refused, even though they hold
    // `webhooks:read` somewhere.
    expect((await ask(reader, other.id)).status).toBe(403);
    // Control: the owner reads the same space fine.
    expect((await ask(currentCtx!, other.id)).status).toBe(200);
  });

  it("neither half of the vocabulary is a 403, not an empty page", async () => {
    // Either half authorises the LISTING (the per-row filter above decides what
    // it contains), so the refusal is for a caller holding neither.
    const denied = await app.request("/api/webhooks?all=true", {
      headers: { "X-Test-Perms": "runs:read" },
    });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { detail: string }).detail).toContain("org-webhooks:read");

    // Control: one half is enough to be let in.
    expect(
      (
        await app.request("/api/webhooks?all=true", {
          headers: { "X-Test-Perms": "org-webhooks:read" },
        })
      ).status,
    ).toBe(200);
  });

  it("a caller with no webhook permission cannot use 404-vs-403 as an existence oracle", async () => {
    // The by-id routes must read the row before they can know its level, so
    // without the guard in `loadWebhookForAction` a permission-less caller
    // would get 404 for an unknown id and 403 for a real one.
    const denials: string[] = [];
    setPermissionDenialHandler((ctx: PermissionDenialContext) => {
      denials.push(ctx.required);
    });
    const real = await app.request(`/api/webhooks/${orgWebhookId}`, {
      headers: { "X-Test-Perms": "runs:read" },
    });
    const fake = await app.request("/api/webhooks/wh_00000000-0000-0000-0000-000000000000", {
      headers: { "X-Test-Perms": "runs:read" },
    });
    expect(real.status).toBe(403);
    expect(fake.status).toBe(403);
    // The hit is decided by the level guard (the row's level is known); the
    // miss by the fallback in `loadWebhookForAction`, where neither half alone
    // was the requirement — so THAT record names the disjunction. One naming a
    // single half would send an operator to grant a permission that was never
    // the whole requirement.
    expect(denials).toEqual(["org-webhooks:read", "webhooks:read|org-webhooks:read"]);
    expect(((await fake.json()) as { detail: string }).detail).toBe(
      "Insufficient permissions: webhooks:read|org-webhooks:read required",
    );
  });

  it("POST /api/webhooks tells a permission-less caller nothing about the space it names", async () => {
    // Everything the create body drives — org membership of the space, whether
    // the caller may enter it — answers differently per case, so without the
    // disjunction guard ahead of the body read a member with no webhook
    // authority could probe space existence through the create route.
    const hidden = await seedSpace({ orgId: currentCtx!.orgId, visibility: "private" });
    const fakeSpaceId = "spc_00000000-0000-0000-0000-000000000000";

    const asRole = (presetRole: "viewer" | "admin") =>
      memberContext(currentCtx!, "member", presetRole);

    const create = (as: TestContext, spaceId: string) =>
      app.request("/api/webhooks", {
        method: "POST",
        headers: { ...authHeaders(as), "Content-Type": "application/json" },
        body: JSON.stringify({
          level: "space",
          spaceId,
          url: "https://example.com/probe",
          events: ["run.success"],
        }),
      });

    const outsider = await asRole("viewer");
    const onHidden = await create(outsider, hidden.id);
    const onFake = await create(outsider, fakeSpaceId);
    expect(onHidden.status).toBe(403);
    expect(onFake.status).toBe(403);
    expect(((await onHidden.json()) as { detail: string }).detail).toBe(
      ((await onFake.json()) as { detail: string }).detail,
    );

    // Discriminator. It used to be that the two ids were distinguishable to a
    // caller the guard admits — a private space answered 404 and a nonexistent
    // one 403 — which proved the single answer above was the guard's doing.
    // That split WAS the oracle: for an org admin, who enters every team space,
    // a 404 meant "this id is somebody's personal space". Both are 404 now, so
    // the discriminator has to rest on something that is not an id's existence.
    //
    // It rests on reach instead: a space the admin CAN enter answers 201, one
    // they cannot answers 404. The guard confines, it does not refuse
    // everything — which is what the assertions above would otherwise pass for.
    const writer = await asRole("admin");
    expect((await create(writer, currentCtx!.defaultSpaceId)).status).toBe(201);
    expect((await create(writer, hidden.id)).status).toBe(404);
    expect((await create(writer, fakeSpaceId)).status).toBe(404);
  });

  it("a lookup failure that is not a miss stays a 500 for the same caller", async () => {
    // Only the miss converts to 403; a failure laundered into an authz answer
    // would read as "you may not know" and nobody would page on the outage.
    const select = db.select.bind(db) as (fields?: Record<string, unknown>) => {
      from: (table: unknown) => unknown;
    };
    const selects = spyOn(db, "select").mockImplementation(((fields?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        if (table === webhooks) throw new Error("connection lost");
        return select(fields).from(table);
      },
    })) as never);
    try {
      const res = await app.request("/api/webhooks/wh_any", {
        headers: { "X-Test-Perms": "runs:read" },
      });
      expect(res.status).toBe(500);
    } finally {
      selects.mockRestore();
    }
  });

  it("a reader still gets 404 for an id that does not exist", async () => {
    // Control: the 403 above is about the caller, not about every miss —
    // someone allowed to read webhooks keeps the honest not-found.
    const res = await app.request("/api/webhooks/wh_00000000-0000-0000-0000-000000000000", {
      headers: inDefaultSpace("webhooks:read,org-webhooks:read"),
    });
    expect(res.status).toBe(404);
  });
});

describe("POST /api/webhooks/{id}/test — a real, signed, outbound delivery", () => {
  let spaceWebhookId: string;
  let orgWebhookId: string;

  // The route queues a delivery; the worker makes it a row. DNS is injected so
  // every target is unresolvable and nothing leaves the process.
  beforeAll(async () => {
    await shutdownWebhookWorker();
    await initWebhookWorker(async () => {
      throw new Error("ENOTFOUND (injected)");
    });
  });
  afterAll(async () => {
    await shutdownWebhookWorker();
  });

  beforeEach(async () => {
    await truncateAll();
    currentCtx = await createTestContext({ orgSlug: "testping" });
    const { orgId, defaultSpaceId } = currentCtx;
    spaceWebhookId = (await seedWebhook({ orgId, spaceId: defaultSpaceId })).id;
    orgWebhookId = (await seedWebhook({ orgId, level: "org" })).id;
  });
  afterEach(() => setPermissionDenialHandler(null));

  const ping = (webhookId: string, perms: string) =>
    app.request(`/api/webhooks/${webhookId}/test`, {
      method: "POST",
      headers: { "X-Test-Perms": perms, "X-Space-Id": currentCtx!.defaultSpaceId },
    });

  const deliveries = (webhookId: string) =>
    db
      .select({ eventType: webhookDeliveries.eventType, attempt: webhookDeliveries.attempt })
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.webhookId, webhookId));

  /** The queued delivery, once the worker has attempted it. */
  async function attempted(webhookId: string) {
    const deadline = Date.now() + 20_000;
    for (;;) {
      const rows = await deliveries(webhookId);
      if (rows.length > 0) return rows;
      if (Date.now() > deadline) throw new Error("no delivery after 20s");
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  it("a writer gets 200, one test.ping attempt in the history, and an audit entry", async () => {
    const res = await ping(spaceWebhookId, "webhooks:read,webhooks:write");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { eventId: string; payload: { type: string } };
    expect(body.payload.type).toBe("test.ping");

    expect(await attempted(spaceWebhookId)).toEqual([{ eventType: "test.ping", attempt: 1 }]);

    const audit = await db
      .select({ resourceId: auditEvents.resourceId, after: auditEvents.after })
      .from(auditEvents)
      .where(eq(auditEvents.action, "webhook.test_sent"));
    expect(audit).toEqual([{ resourceId: spaceWebhookId, after: { eventId: body.eventId } }]);
  });

  it("a reader is refused", async () => {
    expect((await ping(spaceWebhookId, "webhooks:read")).status).toBe(403);
  });

  it("the space grant does not reach an org-level webhook", async () => {
    // `webhooks:write` administers this space's webhooks; an org-level one
    // fans out across every space and is `org-webhooks:write`'s.
    const res = await ping(orgWebhookId, "webhooks:read,webhooks:write");
    expect(res.status).toBe(403);

    // Control: the org half sends it.
    expect((await ping(orgWebhookId, "org-webhooks:read,org-webhooks:write")).status).toBe(200);
  });

  it("an id that does not exist is a 404 for a writer", async () => {
    const res = await ping(
      "wh_00000000-0000-0000-0000-000000000000",
      "webhooks:read,webhooks:write",
    );
    expect(res.status).toBe(404);
  });
});
