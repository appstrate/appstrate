// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";

/** Chosen space ids, unique: a duplicate is a 400. */
const spaceIdsSchema = z
  .array(z.string().min(1))
  .refine((ids) => new Set(ids).size === ids.length, {
    message: "space_ids must not repeat a space",
  });

/** The team axis covers every team space: no space is chosen beside it (400 on `space_ids`). */
function teamAxisAlone<T extends z.ZodType<{ all_team_spaces: boolean; space_ids: string[] }>>(
  schema: T,
) {
  return schema.refine((body) => !(body.all_team_spaces && body.space_ids.length > 0), {
    message:
      "space_ids must be empty while all_team_spaces is true: the axis covers every team space",
    path: ["space_ids"],
  });
}

/** A package's or an OAuth client's whole access, the complete `PUT …/access` body. */
export const reachAccessSchema = teamAxisAlone(
  z
    .object({
      all_personal_spaces: z.boolean(),
      all_team_spaces: z.boolean(),
      space_ids: spaceIdsSchema,
    })
    .strict(),
);

/** The whole access of a connection: the team axis or the spaces chosen one by one. */
export const teamReachAccessSchema = teamAxisAlone(
  z.object({ all_team_spaces: z.boolean(), space_ids: spaceIdsSchema }).strict(),
);
