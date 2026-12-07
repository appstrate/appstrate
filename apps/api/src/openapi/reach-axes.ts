// SPDX-License-Identifier: Apache-2.0

/** OpenAPI object schemas of a reach (`lib/reach-axes.ts` holds the request-body twins). */

const boolean = (description: string) => ({ type: "boolean", description }) as const;
const spaceIds = (description: string) =>
  ({
    type: "array",
    items: { type: "string", minLength: 1 },
    uniqueItems: true,
    description,
  }) as const;

/** The two axes alone, as the library's `org_offer` carries them. */
export function reachAxesSchema(text: {
  description: string;
  all_personal_spaces: string;
  all_team_spaces: string;
}) {
  return {
    type: "object",
    additionalProperties: false,
    required: ["all_personal_spaces", "all_team_spaces"],
    description: text.description,
    properties: {
      all_personal_spaces: boolean(text.all_personal_spaces),
      all_team_spaces: boolean(text.all_team_spaces),
    },
  } as const;
}

/** The whole access of a package or an OAuth client: both axes and the spaces chosen one by one. */
export function reachAccessSchema(text: {
  description: string;
  all_personal_spaces: string;
  all_team_spaces: string;
  space_ids: string;
}) {
  return {
    type: "object",
    additionalProperties: false,
    required: ["all_personal_spaces", "all_team_spaces", "space_ids"],
    description: text.description,
    properties: {
      all_personal_spaces: boolean(text.all_personal_spaces),
      all_team_spaces: boolean(text.all_team_spaces),
      space_ids: spaceIds(text.space_ids),
    },
  } as const;
}

/** The whole access of a connection: the team axis and the spaces chosen one by one. */
export function connectionAccessSchema(text: {
  description: string;
  all_team_spaces: string;
  space_ids: string;
}) {
  return {
    type: "object",
    additionalProperties: false,
    required: ["all_team_spaces", "space_ids"],
    description: text.description,
    properties: {
      all_team_spaces: boolean(text.all_team_spaces),
      space_ids: spaceIds(text.space_ids),
    },
  } as const;
}
