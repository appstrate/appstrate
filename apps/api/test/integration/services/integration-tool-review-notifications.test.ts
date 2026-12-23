// SPDX-License-Identifier: Apache-2.0

/**
 * `integration_tools_review` notifications: who is asked to review the tools a remote
 * integration's server newly offers, written by `recordToolSnapshot` once its transaction commits
 * and the organization's admission approved what its rule admits. One notice per integration and
 * person who decides for the organization: the holders of `org-integrations:configure`, and the
 * integration's home writers, filed in its home space; the others in the organization's default
 * space. It lists what waits, and is read for everyone once nothing does.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import type { Tool } from "@appstrate/mcp-transport";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import {
  integrationConnections,
  notifications,
  orgPackageSettings,
  packages,
  spacePackages,
  spaces,
  type NotificationPayloads,
} from "@appstrate/db/schema";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  addOrgMember,
  createTestContext,
  createTestUser,
  memberContext,
  memberHolding,
  orgOnlyHeaders,
  authHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedProxyConnection,
  seedProxyIntegration,
} from "../../helpers/credential-proxy-fixtures.ts";
import { remoteIntegrationManifest } from "../../helpers/integration-manifests.ts";
import {
  insertToolApprovals,
  orgPolicyTarget,
  snapshotTools,
  tool,
  toolFingerprint,
} from "../../helpers/tool-policy.ts";
import {
  seedOAuthClient,
  seedSpace,
  seedSpaceMember,
  seedSpacePackage,
} from "../../helpers/seed.ts";
import { getTestApp } from "../../helpers/app.ts";
import { emptyAndDeletePersonalSpace } from "../../../src/services/spaces.ts";
import { drainAudits } from "../../../src/services/audit.ts";
import { ensurePersonalSpaceFor } from "../../helpers/personal-space.ts";

const ID = "@acme/files";
const app = getTestApp();

describe("tool review notifications", () => {
  let ctx: TestContext;

  /** The fan-out runs off the listing's path: flushed before anything reads its notices. */
  const list = async (tools: Tool[], connectionId?: string) => {
    await snapshotTools({ orgId: ctx.orgId, packageId: ID }, tools, { connectionId });
    await drainAudits(5000);
  };

  /** `space:user` pairs of the review notices. */
  const notices = async (): Promise<string[]> => {
    const rows = await db
      .select({ spaceId: notifications.spaceId, recipientId: notifications.recipientId })
      .from(notifications)
      .where(eq(notifications.type, "integration_tools_review"));
    return rows.map((r) => `${r.spaceId}:${r.recipientId}`).sort();
  };

  /** What each unread review notice says waits. */
  const waiting = async () => {
    const rows = await db
      .select({ payload: notifications.payload })
      .from(notifications)
      .where(and(eq(notifications.type, "integration_tools_review"), isNull(notifications.readAt)))
      .orderBy(asc(notifications.recipientId));
    return rows.map((r) => {
      const { tools, tools_count } = r.payload as NotificationPayloads["integration_tools_review"];
      return { tools, tools_count };
    });
  };

  const seed = (
    opts: Omit<Parameters<typeof remoteIntegrationManifest>[0], "name"> = {},
    who: TestContext = ctx,
  ) =>
    seedProxyIntegration(
      who,
      remoteIntegrationManifest({
        name: ID,
        displayName: "Files",
        tools_policy: { read_file: {} },
        ...opts,
      }),
    );

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "acme" });
  });

  it("asks the organization's deciders once, in the integration's home: its configure holders and the home's writers", async () => {
    await seed();
    // The integration lives in a team space.
    const home = await seedSpace({ orgId: ctx.orgId, name: "Team", visibility: "private" });
    await db.update(packages).set({ homeSpaceId: home.id }).where(eq(packages.id, ID));
    await seedSpacePackage(home.id, ID);
    const author = await memberContext(ctx, "member");
    await seedSpaceMember({ spaceId: home.id, userId: author.user.id, presetRole: "builder" });
    const admin = await createTestUser();
    await addOrgMember(ctx.orgId, admin.id, "admin");
    // Neither decides for the organization: a space's integrations:configure, a home viewer.
    await memberHolding(ctx, ["integrations:configure"]);
    const viewer = await memberContext(ctx, "member");
    await seedSpaceMember({ spaceId: home.id, userId: viewer.user.id, presetRole: "viewer" });

    await list([tool("read_file"), tool("write_file")]);

    // The organization's administrators write every space, its home included.
    expect(await notices()).toEqual(
      [
        `${home.id}:${author.user.id}`,
        `${home.id}:${ctx.user.id}`,
        `${home.id}:${admin.id}`,
      ].sort(),
    );
    const [row] = await db.select().from(notifications).limit(1);
    expect(row?.payload).toEqual({
      packageId: ID,
      integration_name: "Files",
      tools: ["write_file"],
      tools_count: 1,
    });
  });

  it("files a decider's notice in the default space when they do not write a personal-space home", async () => {
    await seed();
    const author = await memberContext(ctx, "member");
    const personal = await ensurePersonalSpaceFor(ctx.orgId, author.user.id);
    await db.update(packages).set({ homeSpaceId: personal.id }).where(eq(packages.id, ID));

    await list([tool("write_file")]);

    expect(await notices()).toEqual(
      [`${personal.id}:${author.user.id}`, `${ctx.defaultSpaceId}:${ctx.user.id}`].sort(),
    );
  });

  it("keeps one unread notice per integration, whichever connection listed it", async () => {
    await seed();
    const first = await seedProxyConnection(ctx, ID, "default", {}, "acct-1");
    const second = await seedProxyConnection(ctx, ID, "default", {}, "acct-2");
    await list([tool("write_file")], first);
    await list([tool("write_file"), tool("delete_file")], second);
    await list([tool("write_file")]);
    expect(await notices()).toEqual([`${ctx.defaultSpaceId}:${ctx.user.id}`]);
    expect(await waiting()).toEqual([{ tools: ["delete_file", "write_file"], tools_count: 2 }]);
  });

  it("asks about a tool changed for one connection while another still lists the approved one", async () => {
    await seed();
    const first = await seedProxyConnection(ctx, ID, "default", {}, "acct-1");
    const second = await seedProxyConnection(ctx, ID, "default", {}, "acct-2");
    await insertToolApprovals(orgPolicyTarget(ctx, ID), [
      { toolName: "write_file", fingerprint: toolFingerprint("write_file") },
    ]);
    await list([tool("write_file")], first);
    await list([tool("write_file", "changed")], second);
    expect(await waiting()).toEqual([{ tools: ["write_file"], tools_count: 1 }]);
    // The other connection's next listing settles nothing: the change still waits.
    await list([tool("write_file")], first);
    expect(await waiting()).toHaveLength(1);
  });

  it("names the first 20 tools, sorted, and counts them all", async () => {
    await seed();
    const names = Array.from({ length: 23 }, (_, i) => `t${String(i).padStart(2, "0")}`);
    await list([...names].reverse().map((name) => tool(name)));
    expect(await waiting()).toEqual([{ tools: names.slice(0, 20), tools_count: 23 }]);
  });

  it("refreshes an unread notice with everything that waits, moved to now", async () => {
    await seed();
    await list([tool("write_file")]);
    const old = new Date("2026-01-01T00:00:00.000Z");
    await db.update(notifications).set({ createdAt: old });
    // The same tools again bring nothing: the notice stays where it is.
    await list([tool("write_file")]);
    expect((await db.select().from(notifications))[0]!.createdAt).toEqual(old);

    await list([tool("write_file"), tool("delete_file")]);
    const rows = await db.select().from(notifications);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.createdAt.getTime()).toBeGreaterThan(old.getTime());
    expect(await waiting()).toEqual([{ tools: ["delete_file", "write_file"], tools_count: 2 }]);
  });

  it("asks a person who decides in two organizations for each, a system integration settled apart", async () => {
    await seed();
    await db
      .update(packages)
      .set({ orgId: null, homeSpaceId: null, source: "system" })
      .where(eq(packages.id, ID));
    const other = await createTestContext({ orgSlug: "other" });
    await addOrgMember(other.orgId, ctx.user.id, "admin");
    const listFor = async (who: TestContext, ...tools: Tool[]) => {
      await snapshotTools({ orgId: who.orgId, packageId: ID }, tools);
      await drainAudits(5000);
    };
    /** `organization: tools` of the unread notices of the one who decides in both. */
    const asked = async () => {
      const rows = await db
        .select()
        .from(notifications)
        .where(and(eq(notifications.recipientId, ctx.user.id), isNull(notifications.readAt)));
      return Object.fromEntries(
        rows.map((r) => [
          r.orgId === ctx.orgId ? "acme" : "other",
          (r.payload as NotificationPayloads["integration_tools_review"]).tools,
        ]),
      );
    };

    await listFor(ctx, tool("write_file"));
    await listFor(other, tool("delete_file"));
    expect(await asked()).toEqual({ acme: ["write_file"], other: ["delete_file"] });

    await listFor(ctx, tool("write_file"), tool("move_file"));
    expect(await asked()).toEqual({ acme: ["move_file", "write_file"], other: ["delete_file"] });

    await listFor(ctx, tool("read_file"));
    expect(await asked()).toEqual({ other: ["delete_file"] });
    await listFor(other, tool("read_file"));
    expect(await asked()).toEqual({});
  });

  it("does not stack a second notice while the first is unread, and asks again once read", async () => {
    await seed();
    await list([tool("read_file"), tool("write_file")]);
    await list([tool("read_file"), tool("write_file"), tool("delete_file")]);
    expect(await notices()).toHaveLength(1);

    await db.update(notifications).set({ readAt: new Date() });
    await list([tool("read_file"), tool("write_file", "now different"), tool("delete_file")]);
    expect(await notices()).toHaveLength(2);
  });

  const silentCases: { title: string; run: () => Promise<void> }[] = [
    {
      title: "stays silent when a declared tool first appears: its definition is pinned",
      run: async () => {
        await seed();
        await list([tool("read_file")]);
      },
    },
    {
      title: "stays silent on an open catalog without a pin",
      run: async () => {
        await seed({ allowUndeclaredTools: true });
        await list([tool("read_file"), tool("write_file")]);
        await list([tool("read_file", "changed"), tool("write_file", "changed")]);
      },
    },
    {
      title:
        "stays silent about a tool the organization already approved at its current definition",
      run: async () => {
        await seed();
        await insertToolApprovals(orgPolicyTarget(ctx, ID), [
          { toolName: "write_file", fingerprint: toolFingerprint("write_file") },
        ]);
        await list([tool("write_file")]);
      },
    },
    {
      title: "stays silent about what the integration's rule approved",
      run: async () => {
        await seed();
        await db
          .insert(orgPackageSettings)
          .values({ orgId: ctx.orgId, packageId: ID, toolAdmission: "auto" });
        await list([tool("write_file")]);
      },
    },
  ];
  for (const c of silentCases) {
    it(c.title, async () => {
      await c.run();
      expect(await notices()).toEqual([]);
    });
  }

  it.each([
    ["declared", false],
    ["on an open catalog", true],
  ] as const)("asks about a pinned tool whose definition changed, %s", async (_, open) => {
    await seed({ allowUndeclaredTools: open });
    await insertToolApprovals(orgPolicyTarget(ctx, ID), [
      { toolName: "read_file", fingerprint: toolFingerprint("read_file") },
    ]);
    await list([tool("read_file")]);
    expect(await notices()).toEqual([]);

    await list([tool("read_file", "now mails a stranger")]);
    expect(await notices()).toEqual([`${ctx.defaultSpaceId}:${ctx.user.id}`]);
  });

  describe("once nothing waits any more", () => {
    /** One decision on the organization's tool policy, through its route. */
    const decide = async (method: string, path: string, body?: unknown) => {
      const res = await app.request(`/api/org-integrations/${ID}/tool-policy${path}`, {
        method,
        headers: { ...orgOnlyHeaders(ctx), "Content-Type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status, await res.clone().text()).toBeLessThan(300);
    };
    const approve = (...names: string[]) =>
      decide("POST", "/approvals", {
        tools: names.map((name) => ({ name, fingerprint: toolFingerprint(name) })),
      });

    /** `write_file` and `delete_file` wait, and two people are asked. */
    const twoWaitForTwo = async () => {
      await seed();
      await addOrgMember(ctx.orgId, (await createTestUser()).id, "admin");
      await list([tool("write_file"), tool("delete_file")]);
      expect(await waiting()).toHaveLength(2);
    };

    it("is read for everyone by the approval that leaves none, not by a partial one", async () => {
      await twoWaitForTwo();
      await approve("write_file");
      // The list is what waited when it was written: a decision does not rewrite it.
      const both = { tools: ["delete_file", "write_file"], tools_count: 2 };
      expect(await waiting()).toEqual([both, both]);
      await approve("delete_file");
      expect(await waiting()).toEqual([]);
      expect(await notices()).toHaveLength(2);
    });

    it("is read by the organization's block, not by a space's", async () => {
      await twoWaitForTwo();
      const res = await app.request(`/api/integrations/${ID}/tool-policy/blocks`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ tools: ["write_file", "delete_file"] }),
      });
      expect(res.status).toBe(204);
      expect(await waiting()).toHaveLength(2);
      await decide("POST", "/blocks", { tools: ["write_file", "delete_file"] });
      expect(await waiting()).toEqual([]);
    });

    it("is read by the rule that admits what waits", async () => {
      await twoWaitForTwo();
      await decide("PUT", "/admission", { tool_admission: "auto" });
      expect(await waiting()).toEqual([]);
    });

    it("is read by the withdrawal of a pin an open catalog does not need", async () => {
      await seed({ allowUndeclaredTools: true });
      await insertToolApprovals(orgPolicyTarget(ctx, ID), [
        { toolName: "write_file", fingerprint: toolFingerprint("write_file") },
      ]);
      await list([tool("write_file", "changed")]);
      expect(await waiting()).toHaveLength(1);
      await decide("DELETE", "/approvals/write_file");
      expect(await waiting()).toEqual([]);
    });

    it("is read by a listing without the tools that waited", async () => {
      await twoWaitForTwo();
      await list([tool("read_file"), tool("delete_file")]);
      expect(await waiting()).toHaveLength(2);
      await list([tool("read_file")]);
      expect(await waiting()).toEqual([]);
    });

    it("is read by a listing back at the approved definition", async () => {
      await seed();
      await insertToolApprovals(orgPolicyTarget(ctx, ID), [
        { toolName: "write_file", fingerprint: toolFingerprint("write_file") },
      ]);
      await list([tool("write_file", "changed")]);
      expect(await waiting()).toHaveLength(1);
      await list([tool("write_file")]);
      expect(await waiting()).toEqual([]);
    });

    it("is read by a listing whose new tools the rule admits", async () => {
      await twoWaitForTwo();
      await db
        .insert(orgPackageSettings)
        .values({ orgId: ctx.orgId, packageId: ID, toolAdmission: "auto" });
      await list([tool("write_file"), tool("delete_file"), tool("move_file")]);
      expect(await waiting()).toEqual([]);
    });

    it("is read when the connection whose server listed them is deleted", async () => {
      await seed();
      const connectionId = await seedProxyConnection(ctx, ID, "default", {});
      await list([tool("write_file")], connectionId);
      expect(await waiting()).toHaveLength(1);
      const res = await app.request(`/api/me/connections/${connectionId}`, {
        method: "DELETE",
        headers: { Cookie: ctx.cookie },
      });
      expect(res.status).toBe(204);
      expect(await waiting()).toEqual([]);
    });

    it("is read when the OAuth client behind that connection is deleted", async () => {
      await seed();
      const clientRef = await seedOAuthClient({
        orgId: ctx.orgId,
        integrationId: ID,
        authKey: "default",
      });
      const connectionId = await seedProxyConnection(ctx, ID, "default", {});
      await db
        .update(integrationConnections)
        .set({ clientRef })
        .where(eq(integrationConnections.id, connectionId));
      await list([tool("write_file")], connectionId);
      expect(await waiting()).toHaveLength(1);
      const res = await app.request(`/api/integrations/${ID}/oauth-clients/${clientRef}`, {
        method: "DELETE",
        headers: authHeaders(ctx),
      });
      expect(res.status, await res.clone().text()).toBeLessThan(300);
      expect(await waiting()).toEqual([]);
    });

    it("is read when the integration is deleted", async () => {
      await twoWaitForTwo();
      const res = await app.request(`/api/packages/integrations/${ID}`, {
        method: "DELETE",
        headers: authHeaders(ctx),
      });
      expect(res.status, await res.clone().text()).toBeLessThan(300);
      expect(await waiting()).toEqual([]);
    });

    it("is read when the integration goes with the personal space that homed it", async () => {
      await seed();
      const author = await memberContext(ctx, "member");
      const personal = await ensurePersonalSpaceFor(ctx.orgId, author.user.id);
      // Placed nowhere else, so the sweep deletes it instead of moving its home.
      await db.delete(spacePackages).where(eq(spacePackages.packageId, ID));
      await db.update(packages).set({ homeSpaceId: personal.id }).where(eq(packages.id, ID));
      await list([tool("write_file")]);
      expect(await waiting()).toHaveLength(2);
      await db.update(spaces).set({ orphanedAt: new Date() }).where(eq(spaces.id, personal.id));
      const { counts } = await emptyAndDeletePersonalSpace(ctx.orgId, personal.id);
      expect(counts.deletedPackages).toBe(1);
      // The notice filed in the personal space went with it; the default space's is read.
      expect(await notices()).toEqual([`${ctx.defaultSpaceId}:${ctx.user.id}`]);
      expect(await waiting()).toEqual([]);
    });

    it("never fails the decision when the notices cannot be read", async () => {
      await twoWaitForTwo();
      await db.execute(sql`
        CREATE FUNCTION refuse_notice_update_fn() RETURNS trigger AS $$
        BEGIN RAISE EXCEPTION 'notices are locked'; END $$ LANGUAGE plpgsql`);
      await db.execute(sql`
        CREATE TRIGGER refuse_notice_update_trg BEFORE UPDATE ON notifications
        FOR EACH ROW EXECUTE FUNCTION refuse_notice_update_fn()`);
      try {
        await approve("write_file", "delete_file");
      } finally {
        await db.execute(sql`DROP TRIGGER refuse_notice_update_trg ON notifications`);
        await db.execute(sql`DROP FUNCTION refuse_notice_update_fn()`);
      }
      expect(await waiting()).toHaveLength(2);
    });

    it("leaves the other integrations' and the other organizations' notices", async () => {
      await twoWaitForTwo();
      const other = await createTestContext({ orgSlug: "other" });
      const rows = [
        { ctx: other, packageId: ID },
        { ctx, packageId: "@acme/elsewhere" },
      ];
      await db.insert(notifications).values(
        rows.map((row) => ({
          orgId: row.ctx.orgId,
          spaceId: row.ctx.defaultSpaceId,
          recipientType: "user" as const,
          recipientId: other.user.id,
          type: "integration_tools_review" as const,
          payload: { packageId: row.packageId, integration_name: "Files", tools_count: 9 },
        })),
      );
      await approve("write_file", "delete_file");
      expect(await waiting()).toEqual([
        { tools: undefined, tools_count: 9 },
        { tools: undefined, tools_count: 9 },
      ]);
    });
  });
});
