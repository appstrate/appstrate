// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";

/** Chosen space ids, unique: a duplicate is a 400. */
const spaceIdsSchema = z
  .array(z.string().min(1))
  .refine((ids) => new Set(ids).size === ids.length, {
    message: "space_ids must not repeat a space",
  });

/** A package's or an OAuth client's whole access, the complete `PUT …/access` body. */
export const reachAccessSchema = z
  .object({
    all_personal_spaces: z.boolean(),
    all_team_spaces: z.boolean(),
    space_ids: spaceIdsSchema,
  })
  .strict();

/** The whole access of a connection: the team axis and the spaces chosen one by one. */
export const connectionAccessSchema = z
  .object({ all_team_spaces: z.boolean(), space_ids: spaceIdsSchema })
  .strict();
