// SPDX-License-Identifier: Apache-2.0

/**
 * ONE definition of "holds this permission in this team space", stated twice, and the two must agree.
 *
 * `lib/space-role.ts` carries it in memory (`spacePermissions(resolveSpaceRole(...))`) and in SQL
 * (`teamSpacePermissionSql`, which the personal-space derivation reads). The grid is every cell
 * of the rule: org role (owner, admin, member, guest) x visibility (open, closed, private) x
 * explicit row (none, a preset with the permission, a preset without, a custom bundle with, a
 * custom bundle without) x the space's default role (with, without the permission), for the two
 * permissions the derivation asks whose presets split differently (a runner runs and does not read).
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { sql } from "drizzle-orm";
import type { OrgRole, SpaceRolePreset, SpaceVisibility } from "@appstrate/core/permissions";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { addOrgMember, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedBareUser, seedSpace, seedSpaceMember, seedSpaceRole } from "../../helpers/seed.ts";
import { presetPermissions, type Permission } from "../../../src/lib/permissions.ts";
import {
  resolveSpaceRole,
  spacePermissions,
  teamSpacePermissionSql,
  type SpaceMemberRow,
} from "../../../src/lib/space-role.ts";

getTestApp();

const CASES: { permission: Permission; with: SpaceRolePreset; without: SpaceRolePreset }[] = [
  { permission: "agents:run", with: "runner", without: "viewer" },
  { permission: "agents:read", with: "viewer", without: "runner" },
];

const ORG_ROLES: OrgRole[] = ["owner", "admin", "member", "guest"];
const VISIBILITIES: SpaceVisibility[] = ["open", "closed", "private"];
const ROWS = ["none", "preset-with", "preset-without", "custom-with", "custom-without"] as const;
const DEFAULTS = ["with", "without"] as const;

let ctx: TestContext;

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext();
});

describe.each(CASES)(
  "teamSpacePermissionSql and spacePermissions(resolveSpaceRole(...)) agree on $permission",
  ({ permission: PERMISSION, with: WITH, without: WITHOUT }) => {
    it("with a preset that grants the permission and one that does not", () => {
      expect(presetPermissions(WITH).has(PERMISSION)).toBe(true);
      expect(presetPermissions(WITHOUT).has(PERMISSION)).toBe(false);
    });

    it("on every cell of the grid", async () => {
      const withBundle = await seedSpaceRole({ orgId: ctx.orgId, permissions: [PERMISSION] });
      const withoutBundle = await seedSpaceRole({ orgId: ctx.orgId, permissions: ["runs:read"] });
      const bundles = { "custom-with": withBundle, "custom-without": withoutBundle };

      const mismatches: string[] = [];
      for (const orgRole of ORG_ROLES) {
        for (const visibility of VISIBILITIES) {
          for (const row of ROWS) {
            for (const label of DEFAULTS) {
              const defaultRole = label === "with" ? WITH : WITHOUT;
              const userId = await seedBareUser();
              await addOrgMember(ctx.orgId, userId, orgRole);
              const space = await seedSpace({
                orgId: ctx.orgId,
                name: "Parity",
                visibility,
                defaultRole,
              });

              let memberRow: SpaceMemberRow | null = null;
              if (row === "preset-with" || row === "preset-without") {
                const preset = row === "preset-with" ? WITH : WITHOUT;
                await seedSpaceMember({ spaceId: space.id, userId, presetRole: preset });
                memberRow = { ref: { kind: "preset", preset } };
              } else if (row !== "none") {
                const role = bundles[row];
                await seedSpaceMember({
                  spaceId: space.id,
                  userId,
                  presetRole: null,
                  customRoleId: role.id,
                });
                memberRow = { ref: { kind: "custom", role } };
              }

              const expected = spacePermissions(
                resolveSpaceRole(orgRole, space, memberRow, userId, null),
              ).has(PERMISSION);
              const [hit] = await db
                .select({
                  ok: sql<boolean>`${teamSpacePermissionSql(
                    sql`${userId}::text`,
                    {
                      id: sql`${space.id}::text`,
                      orgId: sql`${ctx.orgId}::uuid`,
                      visibility: sql`${visibility}::text`,
                      defaultRole: sql`${defaultRole}::text`,
                    },
                    PERMISSION,
                  )}`,
                })
                .from(sql`(SELECT 1) one`);
              if (hit!.ok !== expected) {
                mismatches.push(
                  `${orgRole}/${visibility}/${row}/default-${label}: ts=${expected} sql=${hit!.ok}`,
                );
              }
            }
          }
        }
      }
      expect(mismatches).toEqual([]);
    });
  },
);
