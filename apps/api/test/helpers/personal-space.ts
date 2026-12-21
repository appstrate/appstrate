// SPDX-License-Identifier: Apache-2.0

/**
 * What the suites that act in a personal space share: a member's own space, the caller's as
 * `GET /api/spaces` lists it, and the delete floor every role short of `admin` carries there.
 */

import { expect } from "bun:test";
import { ensurePersonalSpace } from "@appstrate/db/provision-org";
import { PERSONAL_CAP_DELETE_PERMISSIONS } from "../../src/lib/space-role.ts";
import { getTestApp } from "./app.ts";
import { orgOnlyHeaders, type TestContext } from "./auth.ts";
import { db } from "./db.ts";

export interface ListedSpace {
  id: string;
  personal: boolean;
  role: { preset_role?: string; custom_role_id?: string; name: string } | null;
  permissions: string[];
  shows_studio: boolean;
}

/** The four delete permissions an owner holds on top of a role short of `admin`. */
export const DELETES: readonly string[] = PERSONAL_CAP_DELETE_PERMISSIONS;

/** The personal space of `userId`, a member of `orgId`. */
export async function ensurePersonalSpaceFor(orgId: string, userId: string) {
  const space = await db.transaction((tx) => ensurePersonalSpace(tx, orgId, userId));
  if (!space) throw new Error(`${userId} is no member of ${orgId}`);
  return space;
}

/** The caller's own personal space, provisioned, as `GET /api/spaces` lists it. */
export async function personalOf(ctx: TestContext): Promise<ListedSpace> {
  await ensurePersonalSpaceFor(ctx.orgId, ctx.user.id);
  const res = await getTestApp().request("/api/spaces", { headers: orgOnlyHeaders(ctx) });
  expect(res.status, await res.clone().text()).toBe(200);
  const own = ((await res.json()) as { data: ListedSpace[] }).data.filter((s) => s.personal);
  expect(own).toHaveLength(1);
  return own[0]!;
}
