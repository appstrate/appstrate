// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";

/** Chosen space ids, unique: a duplicate is a 400. */
const spaceIdsSchema = z
  .array(z.string().min(1))
  .refine((ids) => new Set(ids).size === ids.length, {
    message: "space_ids must not repeat a space",
  });

/** The complete `PUT …/access` body of a package, an OAuth client or a connection; the team axis excludes chosen spaces (400 on `space_ids`). */
export const reachAccessSchema = z
  .object({ all_team_spaces: z.boolean(), space_ids: spaceIdsSchema })
  .strict()
  .refine((body) => !(body.all_team_spaces && body.space_ids.length > 0), {
    message:
      "space_ids must be empty while all_team_spaces is true: the axis covers every team space",
    path: ["space_ids"],
  });
