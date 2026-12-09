// SPDX-License-Identifier: Apache-2.0

/**
 * `<prefix>.access_changed` names the team spaces a change entered and left by id, never a
 * personal space (RBAC §3.6): those are counted, and each still gets its own `space_entered` /
 * `space_left` in the personal space.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { db } from "@appstrate/db/client";
import { auditEvents } from "@appstrate/db/schema";
import { eq } from "drizzle-orm";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext } from "../../helpers/auth.ts";
import { seedSpace } from "../../helpers/seed.ts";
import { recordSystemReachChange } from "../../../src/services/audit.ts";

describe("a whole-access change audit", () => {
  beforeEach(async () => {
    await truncateAll();
  });

  it("counts the personal spaces it entered and left instead of naming them in the home", async () => {
    const ctx = await createTestContext({ orgSlug: "audit-reach" });
    const team = await seedSpace({ orgId: ctx.orgId, name: "Team" });
    const entered = await seedSpace({
      orgId: ctx.orgId,
      name: "Entered",
      ownerUserId: ctx.user.id,
      visibility: "private",
    });

    await recordSystemReachChange({
      prefix: "package",
      resourceType: "package",
      resourceId: "@scope/agent",
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      before: { allPersonalSpaces: false, allTeamSpaces: false, spaceIds: [] },
      after: { allPersonalSpaces: true, allTeamSpaces: false, spaceIds: [team.id] },
      left: [],
      entered: [team.id],
      unnamedEntered: [entered.id],
      disabledScheduleIds: [],
    });

    const rows = await db.select().from(auditEvents).where(eq(auditEvents.orgId, ctx.orgId));
    const changed = rows.filter((row) => row.action === "package.access_changed");
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({
      spaceId: ctx.defaultSpaceId,
      after: { enteredSpaceIds: [team.id], leftSpaceIds: [], personalSpacesEntered: 1 },
    });
    expect(changed[0]!.after).not.toHaveProperty("personalSpacesLeft");
    expect(
      rows
        .filter((row) => row.action === "package.space_entered")
        .map((row) => row.spaceId)
        .sort(),
    ).toEqual([team.id, entered.id].sort());
  });

  it("counts the personal spaces left the same way", async () => {
    const ctx = await createTestContext({ orgSlug: "audit-reach-left" });
    const left = await seedSpace({
      orgId: ctx.orgId,
      name: "Left",
      ownerUserId: ctx.user.id,
      visibility: "private",
    });
    await recordSystemReachChange({
      prefix: "integration.oauth_client",
      resourceType: "integration",
      resourceId: "@scope/gmail#google#client",
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      before: { allPersonalSpaces: true, allTeamSpaces: false, spaceIds: [] },
      after: { allPersonalSpaces: false, allTeamSpaces: false, spaceIds: [] },
      left: [],
      unnamedLeft: [left.id],
      entered: [],
      disabledScheduleIds: [],
    });
    const rows = await db.select().from(auditEvents).where(eq(auditEvents.orgId, ctx.orgId));
    expect(
      rows.find((row) => row.action === "integration.oauth_client.access_changed")?.after,
    ).toMatchObject({ leftSpaceIds: [], personalSpacesLeft: 1 });
    expect(
      rows.filter((row) => row.action === "integration.oauth_client.space_left"),
    ).toMatchObject([{ spaceId: left.id }]);
  });
});
