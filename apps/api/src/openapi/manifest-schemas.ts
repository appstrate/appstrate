// SPDX-License-Identifier: Apache-2.0

/**
 * The manifest of each package type as an OpenAPI component.
 *
 * A route reads `manifest` as an open object and validates it afterwards with `validateManifest`
 * (`@appstrate/core/validation`), so the route's own body schema says nothing of its fields. The
 * JSON Schema published here is the one `@appstrate/core/schemas` generates from those validators:
 * a caller reading the spec, or an operation's `describe`, sees the fields the server asks for.
 */

import { agentSchema, integrationSchema, skillSchema } from "@appstrate/core/schemas";

const JSON_SCHEMA_DIALECT = "https://json-schema.org/draft/2020-12/schema";

/** What the validator asks of every manifest type and JSON Schema does not express. */
const SEMVER_RULES =
  "`version` is a semver version (`1.2.0`, not `1.2`). Each value under `dependencies.skills` " +
  "and `dependencies.integrations` is a semver range (`^1.2.0`, `1.2.0`, `*`), never a dist-tag " +
  "such as `latest`.";

/**
 * A reference to the JSON Schema dialect resolves outside the spec, and its target is a recursive
 * meta-schema no reader of the spec needs: state what it stands for instead.
 */
function withoutDialectRefs(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(withoutDialectRefs);
  if (!node || typeof node !== "object") return node;
  const record = node as Record<string, unknown>;
  if (record.$ref === JSON_SCHEMA_DIALECT) {
    return {
      type: "object",
      additionalProperties: true,
      description: "A JSON Schema 2020-12 document.",
    };
  }
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, withoutDialectRefs(value)]),
  );
}

/** What a standalone JSON Schema document carries about itself: a component states its own. */
const DOCUMENT_KEYS = new Set(["$schema", "$comment", "title", "description"]);

function manifestComponent(
  schema: Record<string, unknown>,
  description: string,
): Record<string, unknown> {
  const body = Object.fromEntries(
    Object.entries(schema).filter(([key]) => !DOCUMENT_KEYS.has(key)),
  );
  return { description, ...(withoutDialectRefs(body) as Record<string, unknown>) };
}

/** `defaultInlineDisplayName` (`services/inline-run-preflight.ts`) names an inline agent itself. */
const inlineAgentSchema = {
  ...agentSchema,
  required: (agentSchema.required as string[]).filter((field) => field !== "display_name"),
};

export const manifestSchemas = {
  AgentManifest: manifestComponent(
    agentSchema,
    'Agent manifest (AFPS agent, `type: "agent"`). Appstrate\'s extensions live under `_meta` keys of ' +
      'the `dev.appstrate/` namespace (`_meta["dev.appstrate/*"]`, AFPS §10). ' +
      SEMVER_RULES +
      "\n\n`dependencies` holds versions only: the tools, scopes, `auth_key` and `required` of an " +
      "integration go in `integrations_configuration`, whose every key must also be a key of " +
      "`dependencies.integrations`.\n\nThe `SKILL.md` of a skill under `dependencies.skills` is in " +
      "the agent's system prompt from the start of the run; with `on_demand: true` in " +
      "`skills_configuration`, whose every key must also be a key of `dependencies.skills`, the " +
      "agent is given its name and description, and reads it when it needs it.",
  ),
  InlineAgentManifest: manifestComponent(
    inlineAgentSchema,
    "The manifest of an inline run: an `AgentManifest` that may leave out `display_name`, the run " +
      "then being named after `name`.",
  ),
  SkillManifest: manifestComponent(
    skillSchema,
    'Skill manifest (AFPS skill, `type: "skill"`). ' + SEMVER_RULES,
  ),
  IntegrationManifest: manifestComponent(
    integrationSchema,
    'Integration manifest (AFPS integration, `type: "integration"`). ' + SEMVER_RULES,
  ),
} as const;
