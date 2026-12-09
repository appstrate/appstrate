// SPDX-License-Identifier: Apache-2.0

/** Shared fixtures of the parity tests: every reach an offer can have, and one space of each kind. */

import type { ReachAccess, SpaceKind } from "../../src/services/space-reach.ts";
import { memberContext, type TestContext } from "./auth.ts";
import { seedSpace } from "./seed.ts";

/** No offer, then the offer (every team space; a personal space derives from it). */
export const OFFERS: { label: string; offer: Pick<ReachAccess, "allTeamSpaces"> | null }[] = [
  { label: "not offered", offer: null },
  { label: "offered to every team space", offer: { allTeamSpaces: true } },
];

/** One space of each kind: the default (team) space and a member's personal space. */
export async function seedSpaceKinds(ctx: TestContext): Promise<Record<SpaceKind, string>> {
  const personal = async (name: string, ownerUserId: string) =>
    (await seedSpace({ orgId: ctx.orgId, name, ownerUserId, visibility: "private" })).id;
  return {
    team: ctx.defaultSpaceId,
    personal: await personal("Member personal", (await memberContext(ctx, "member")).user.id),
  };
}
