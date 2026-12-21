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

/** Rules every manifest type shares that JSON Schema does not express. */
const SHARED_RULES =
  "`name` is the package id (`@scope/name`). `version` is a semver version (`1.2.0`, not `1.2`). " +
  "Each value under `dependencies.skills` and `dependencies.integrations` is a semver RANGE " +
  "(`^1.2.0`, `1.2.0`, `*`), never a dist-tag such as `latest`.";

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

/** A generated manifest schema, minus what only a standalone JSON Schema document carries. */
function manifestComponent(
  schema: Record<string, unknown>,
  description: string,
): Record<string, unknown> {
  const { $schema: _dialect, title: _title, description: _description, ...body } = schema;
  return { description, ...(withoutDialectRefs(body) as Record<string, unknown>) };
}

/**
 * A manifest schema as a READ returns it: the same fields, none of them guaranteed. A write is
 * validated, a read returns what is stored, and a manifest stored before a rule existed (a
 * published version is immutable) is returned as it is.
 */
function asStored(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(asStored);
  if (!node || typeof node !== "object") return node;
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key, value]) => !(key === "required" && Array.isArray(value)))
      .map(([key, value]) => [key, asStored(value)]),
  );
}

const agentManifest = manifestComponent(
  agentSchema,
  'Agent manifest (AFPS agent, `type: "agent"`). Appstrate\'s extensions live under `_meta` keys of ' +
    'the `dev.appstrate/` namespace (`_meta["dev.appstrate/*"]`, AFPS §10). ' +
    SHARED_RULES +
    " `dependencies` holds versions only: the tools, scopes, `auth_key` and `required` of an " +
    "integration go in `integrations_configuration`, whose every key must also be a key of " +
    '`dependencies.integrations`. `input` and `output` are wrappers, `{ schema: { type: "object", ' +
    "properties: { … } } }`, never a bare JSON Schema.",
);

export const manifestSchemas = {
  AgentManifest: agentManifest,
  StoredAgentManifest: {
    ...(asStored(agentManifest) as Record<string, unknown>),
    description:
      "An agent manifest as stored: the fields of `AgentManifest`, which a write must satisfy. " +
      "A read returns the manifest as it was saved, so a rule added since is not guaranteed on it.",
  },
  SkillManifest: manifestComponent(
    skillSchema,
    'Skill manifest (AFPS skill, `type: "skill"`). ' +
      SHARED_RULES +
      " The `name` and `description` an agent reads are the frontmatter of `SKILL.md`, a different " +
      "namespace from this `name`.",
  ),
  IntegrationManifest: manifestComponent(
    integrationSchema,
    'Integration manifest (AFPS integration, `type: "integration"`). ' +
      SHARED_RULES +
      " Each auth declares at least one `authorized_uris` entry unless it sets `allow_all_uris: true`, " +
      "which an auth whose credential is injected over HTTP may not.",
  ),
} as const;
