// SPDX-License-Identifier: Apache-2.0

/** Script `0060` against the test database: the preset default role moves from `org_settings` to its column. */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { db, toRows } from "@appstrate/db/client";
import { organizations } from "@appstrate/db/schema";
import { runPersonalSpacePresetRole } from "../migration/0060-personal-space-preset-role.ts";
import { truncateAll } from "../../apps/api/test/helpers/db.ts";
import { createTestContext, type TestContext } from "../../apps/api/test/helpers/auth.ts";

const lines: string[] = [];
const run = (apply: boolean) =>
  runPersonalSpacePresetRole({ apply, out: (line) => lines.push(line) });
/** Organizations still holding the retired key: exactly what the script moves. */
const pending = async () => {
  const [row] = toRows<{ pending: number }>(
    await db.execute(
      sql`SELECT count(*)::int AS pending FROM organizations WHERE org_settings ? 'personal_space_role'`,
    ),
  );
  return row!.pending;
};
const rowOf = async (ctx: TestContext) =>
  (await db.select().from(organizations).where(eq(organizations.id, ctx.orgId)))[0]!;

describe("0060 — the personal-space preset role leaves org_settings", () => {
  let viewer: TestContext;
  let untouched: TestContext;

  beforeEach(async () => {
    await truncateAll();
    lines.length = 0;
    viewer = await createTestContext({ orgSlug: "mig0060-viewer" });
    untouched = await createTestContext({ orgSlug: "mig0060-none" });
    await db
      .update(organizations)
      .set({ orgSettings: { personal_space_role: "viewer", dashboard_sso_enabled: true } })
      .where(eq(organizations.id, viewer.orgId));
  });

  it("a dry run writes nothing", async () => {
    expect(await pending()).toBe(1);
    const dry = await run(false);
    expect(lines.at(-1)).toContain("DRY RUN");
    expect(dry.moved).toHaveLength(1);
    expect((await rowOf(viewer)).orgSettings).toHaveProperty("personal_space_role", "viewer");
    expect((await rowOf(viewer)).personalSpacePresetRole).toBeNull();
    expect(await pending()).toBe(1);
  });

  it("--apply copies the preset, removes the key, keeps other keys", async () => {
    const updatedAtBefore = (await rowOf(viewer)).updatedAt;
    await run(true);
    expect(lines.at(-1)).toBe("0060: APPLIED — committed.");
    const v = await rowOf(viewer);
    expect(v.updatedAt).toEqual(updatedAtBefore);
    expect(v.personalSpacePresetRole).toBe("viewer");
    expect(v.orgSettings).toEqual({ dashboard_sso_enabled: true });
    expect((await rowOf(untouched)).personalSpacePresetRole).toBeNull();
    expect(await pending()).toBe(0);
  });

  it("a second --apply writes nothing", async () => {
    await run(true);
    const again = await run(true);
    expect(again.moved).toEqual([]);
    expect(await pending()).toBe(0);
  });
});
