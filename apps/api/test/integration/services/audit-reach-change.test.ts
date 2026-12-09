// SPDX-License-Identifier: Apache-2.0

/**
 * `<prefix>.access_changed` names the spaces a change left by id, never a personal space (RBAC
 * §3.6): the personal home an OAuth client leaves when its integration moves is counted, and still
 * gets its own `space_left`.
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

  it("counts a personal space left instead of naming it in the home", async () => {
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
      before: { allTeamSpaces: false, spaceIds: [] },
      after: { allTeamSpaces: false, spaceIds: [] },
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
