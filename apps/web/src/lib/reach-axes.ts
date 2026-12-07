// SPDX-License-Identifier: Apache-2.0

import type { components } from "../api/client";

/** The axes every reach subject has (an org offer, an OAuth client's access); a subject without a personal axis keeps `"none"`. */
export type ReachAxes = components["schemas"]["OrgOffer"];

/** Whether a draft's axes are the stored ones. */
export function sameAxes(a: ReachAxes, b: ReachAxes): boolean {
  return a.personal_spaces === b.personal_spaces && a.all_team_spaces === b.all_team_spaces;
}
