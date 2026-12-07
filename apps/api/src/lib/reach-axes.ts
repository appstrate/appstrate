// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";

/**
 * The two axes of a reach, as a request body carries them: which personal spaces (`personalSpaces`
 * names the values the subject takes) and whether every team space. An organization offer
 * (`none | admins | all`) and an integration OAuth client (`none | all`) are written with these two
 * and nothing else; the team spaces chosen one by one have doors of their own.
 */
export function reachAxesSchema<const P extends readonly [string, ...string[]]>(personalSpaces: P) {
  return z
    .object({ personal_spaces: z.enum(personalSpaces), all_team_spaces: z.boolean() })
    .strict();
}
