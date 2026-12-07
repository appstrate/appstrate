// SPDX-License-Identifier: Apache-2.0

/** Shared fixtures of the parity tests: every reach an offer can have, and one space of each kind. */

import type { OrgOffer } from "../../src/services/package-placement.ts";
import type { SpaceKind } from "../../src/services/space-reach.ts";
import { memberContext, type TestContext } from "./auth.ts";
import { seedSpace } from "./seed.ts";

/** No offer, then every reach the two axes allow (both off is no offer at all). */
export const OFFERS: { label: string; offer: OrgOffer | null }[] = [
  { label: "not offered", offer: null },
  ...[false, true].flatMap((allPersonalSpaces) =>
    [false, true]
      .filter((allTeamSpaces) => allPersonalSpaces || allTeamSpaces)
      .map((allTeamSpaces) => ({
        label: `offered personal=${allPersonalSpaces} teams=${allTeamSpaces}`,
        offer: { allPersonalSpaces, allTeamSpaces },
      })),
  ),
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
