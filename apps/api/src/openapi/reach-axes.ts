// SPDX-License-Identifier: Apache-2.0

/**
 * The two axes of a reach as an OpenAPI object schema: which personal spaces (`personalSpaces`, the
 * values the subject takes) and whether every team space. An organization offer
 * (`none | admins | all`) and an integration OAuth client (`none | all`) are written with these two
 * and nothing else (`lib/reach-axes.ts` is the request-body twin); each states what the axes mean
 * for it.
 */
export function reachAxesSchema(
  personalSpaces: readonly string[],
  text: { description: string; personal_spaces: string; all_team_spaces: string },
) {
  return {
    type: "object",
    additionalProperties: false,
    required: ["personal_spaces", "all_team_spaces"],
    description: text.description,
    properties: {
      personal_spaces: {
        type: "string",
        enum: [...personalSpaces],
        description: text.personal_spaces,
      },
      all_team_spaces: { type: "boolean", description: text.all_team_spaces },
    },
  } as const;
}
