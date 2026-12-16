// SPDX-License-Identifier: Apache-2.0

/**
 * `integration_tools_review` notifications: who is asked to review the tools a remote
 * integration's server newly offers, written by `recordToolSnapshot` once its transaction commits
 * and the organization's admission approved what its rule admits. One notice per integration and
 * person who decides for the organization: the holders of `org-integrations:configure`, and the
 * integration's home writers, filed in its home space; the others in the organization's default
 * space.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { eq } from "drizzle-orm";
import { notifications, orgPackageSettings, packages } from "@appstrate/db/schema";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  addOrgMember,
  createTestContext,
  createTestUser,
  memberContext,
  memberHolding,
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
import { seedSpace, seedSpaceMember, seedSpacePackage } from "../../helpers/seed.ts";
import { drainAudits } from "../../../src/services/audit.ts";
import { ensurePersonalSpaceFor } from "../../../src/services/spaces.ts";

const ID = "@acme/files";

describe("tool review notifications", () => {
  let ctx: TestContext;

  /** The fan-out runs off the listing's path: flushed before anything reads its notices. */
  const list = async (tools: Tool[], connectionId?: string) => {
    await snapshotTools({ orgId: ctx.orgId, packageId: ID }, tools, { connectionId });
    await drainAudits(5000);
  };

  /** `space:user` pairs of the unread review notices. */
  const notices = async (): Promise<string[]> => {
    const rows = await db
      .select({ spaceId: notifications.spaceId, recipientId: notifications.recipientId })
      .from(notifications)
      .where(eq(notifications.type, "integration_tools_review"));
    return rows.map((r) => `${r.spaceId}:${r.recipientId}`).sort();
  };

  const seed = (opts: { allowUndeclaredTools?: boolean } = {}) =>
    seedProxyIntegration(
      ctx,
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
    expect(row?.payload).toEqual({ packageId: ID, integration_name: "Files" });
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
});
