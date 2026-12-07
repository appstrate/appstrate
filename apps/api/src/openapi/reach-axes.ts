// SPDX-License-Identifier: Apache-2.0

/** The two axes of a reach as an OpenAPI object schema (`lib/reach-axes.ts` is the request-body twin). */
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
