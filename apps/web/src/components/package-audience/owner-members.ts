// SPDX-License-Identifier: Apache-2.0

import { routeVerdict } from "../../lib/route-access";
import { isSpaceEnterable } from "../../lib/space-lists";

/**
 * Whether the reader may open the owner space's members page, the space route the link leads to
 * (`/o/:org/s/:space/settings/members`), judged by that space's own grants: a team space the reader
 * enters, where the route's permissions hold. A personal space has no members page.
 */
export function ownerMembersReachable(
  home:
    | { personal: boolean; access: string; permissions: readonly string[]; shows_studio: boolean }
    | undefined,
): boolean {
  return (
    !!home &&
    isSpaceEnterable(home) &&
    routeVerdict(
      "/o/:org/s/:space/settings/members",
      (permission) => home.permissions.includes(permission),
      home.shows_studio,
      {},
      home.personal,
    ) === "granted"
  );
}
