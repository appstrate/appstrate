// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";

/** The two axes of a reach as a request body carries them: which personal spaces, and every team space or not. */
export function reachAxesSchema<const P extends readonly [string, ...string[]]>(personalSpaces: P) {
  return z
    .object({ personal_spaces: z.enum(personalSpaces), all_team_spaces: z.boolean() })
    .strict();
}
