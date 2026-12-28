// SPDX-License-Identifier: Apache-2.0

/**
 * Generate Appstrate JSON Schema files from the canonical AFPS JSON Schemas.
 *
 * Each file starts from the JSON Schema `@afps-spec/schema` publishes (`v0/*.schema.json`),
 * which carries the cross-field rules its generator writes in JSON Schema terms. Core's own
 * additions are the fields its Zod redefines on top of the AFPS Zod, converted to JSON Schema
 * Draft 2020-12, and the `delivery.http.in` values the platform injects at. Core's `superRefine`
 * rules have no JSON Schema form and stay Zod-only.
 *
 * Usage: bun scripts/generate-schemas.ts
 */

import type { z } from "zod";
import { toJSONSchema } from "zod/v4/core";
import {
  afpsJsonSchemaOverride,
  agentManifestObjectSchema as afpsAgentManifestObjectSchema,
  integrationManifestSchema as afpsIntegrationManifestSchema,
  skillManifestSchema as afpsSkillManifestSchema,
} from "@afps-spec/schema";
import { agentManifestSchema, skillManifestSchema } from "../src/validation.ts";
import { HTTP_DELIVERY_PLACEMENTS } from "@appstrate/afps-shared/delivery-http";
import { AUTH_TYPE_HTTP_PLACEMENTS, integrationManifestSchema } from "../src/integration.ts";

// Bun-native pathing — `import.meta.dir` is the directory of this script.
const OUTPUT_DIR = `${import.meta.dir}/../schema`;

type ObjectSchema = z.ZodObject<z.ZodRawShape>;
type JsonSchema = Record<string, unknown> & {
  properties: Record<string, unknown>;
  required?: string[];
};

const appstrateSchemas: {
  filename: string;
  title: string;
  description: string;
  schema: ObjectSchema;
  afps: ObjectSchema;
  /** A difference deep in a field: redefining the whole field would drop AFPS's cross-field rules. */
  narrow?: (schema: JsonSchema) => JsonSchema;
}[] = [
  {
    filename: "agent.schema.json",
    title: "Appstrate Agent Manifest",
    description: "Appstrate agent manifest — extends AFPS agent.",
    schema: agentManifestSchema as unknown as ObjectSchema,
    afps: afpsAgentManifestObjectSchema as unknown as ObjectSchema,
  },
  {
    filename: "skill.schema.json",
    title: "Appstrate Skill Manifest",
    description: "Appstrate skill manifest — AFPS skill with relaxed optional metadata.",
    schema: skillManifestSchema as unknown as ObjectSchema,
    afps: afpsSkillManifestSchema as unknown as ObjectSchema,
  },
  {
    filename: "integration.schema.json",
    title: "Appstrate Integration Manifest",
    description:
      "Appstrate integration manifest — the canonical AFPS schema, `delivery.http.in` narrowed to the placements Appstrate injects. Appstrate's own rules (authorized_uris, delivery and scope-catalog policies, per-tool auth keys) are Zod refinements in packages/core/src/integration.ts, with no JSON Schema form.",
    schema: integrationManifestSchema as unknown as ObjectSchema,
    afps: afpsIntegrationManifestSchema as unknown as ObjectSchema,
    narrow: withAcceptedPlacements,
  },
];

async function canonicalSchema(filename: string): Promise<JsonSchema> {
  const path = Bun.resolveSync(`@afps-spec/schema/v0/${filename}`, import.meta.dir);
  return (await Bun.file(path).json()) as JsonSchema;
}

/** The canonical schema with the fields core's Zod redefines replaced by their core form. */
function withAppstrateAdditions(
  canonical: JsonSchema,
  entry: (typeof appstrateSchemas)[number],
): JsonSchema {
  const redefined = Object.keys(entry.schema.shape).filter(
    (key) => entry.schema.shape[key] !== entry.afps.shape[key],
  );
  if (redefined.length === 0) return canonical;
  const core = toJSONSchema(entry.schema, {
    unrepresentable: "any",
    target: "draft-2020-12",
    override: afpsJsonSchemaOverride,
  }) as JsonSchema;
  const properties = { ...canonical.properties };
  for (const key of redefined) properties[key] = core.properties[key];
  const required = [
    ...(canonical.required ?? []).filter((key) => !redefined.includes(key)),
    ...(core.required ?? []).filter((key) => redefined.includes(key)),
  ];
  return { ...canonical, properties, required };
}

const QUERY_AUTH_TYPES = Object.entries(AUTH_TYPE_HTTP_PLACEMENTS)
  .filter(([, placements]) => placements.includes("query"))
  .map(([type]) => `\`${type}\``)
  .join(" and ");

const PLACEMENT_DESCRIPTION =
  "Where each request carries the credential. `header`: the choice whenever the API accepts it, " +
  "since servers and proxies write query strings in their logs. `query`: the URL parameter `name`, " +
  `for an API that reads its key nowhere else; auth types ${QUERY_AUTH_TYPES} only. A key the API ` +
  "wants in the URL path or in the body is not declared here: declare it under `delivery.env` and " +
  "write `{{field}}` in the `api_call` target or body.";

/** `schema` with `delivery.http.in` offering the {@link HTTP_DELIVERY_PLACEMENTS} only. */
export function withAcceptedPlacements<T extends object>(schema: T): T {
  const narrowed = structuredClone(schema);
  const at =
    "properties.auths.additionalProperties.properties.delivery.properties.http.properties.in";
  const placement = at
    .split(".")
    .reduce<unknown>((node, key) => (node as JsonSchema | undefined)?.[key], narrowed);
  const { enum: offered } = (placement ?? {}) as { enum?: unknown };
  if (!Array.isArray(offered) || !HTTP_DELIVERY_PLACEMENTS.every((p) => offered.includes(p))) {
    throw new Error(
      `The AFPS integration schema has no delivery.http.in enum holding ${HTTP_DELIVERY_PLACEMENTS.join(", ")} at ${at}`,
    );
  }
  Object.assign(placement as object, {
    enum: [...HTTP_DELIVERY_PLACEMENTS],
    description: PLACEMENT_DESCRIPTION,
  });
  return narrowed;
}

/** Every Appstrate schema file, as `generate:schemas` writes it and `schema-parity.test.ts` reads it. */
export async function buildAppstrateSchemas(): Promise<{ filename: string; schema: JsonSchema }[]> {
  return Promise.all(
    appstrateSchemas.map(async (entry) => {
      const built = withAppstrateAdditions(await canonicalSchema(entry.filename), entry);
      // Not the canonical document: its `$id`, title and description name the AFPS one.
      const {
        $id: _id,
        $schema,
        title: _title,
        description: _description,
        ...canonical
      } = entry.narrow?.(built) ?? built;
      return {
        filename: entry.filename,
        schema: { $schema, title: entry.title, description: entry.description, ...canonical },
      };
    }),
  );
}

if (import.meta.main) {
  await Bun.$`mkdir -p ${OUTPUT_DIR}`.quiet();
  const built = await buildAppstrateSchemas();
  for (const { filename, schema } of built) {
    await Bun.write(`${OUTPUT_DIR}/${filename}`, JSON.stringify(schema, null, 2) + "\n");
    console.log(`  ✓ ${filename}`);
  }
  console.log(`\nGenerated ${built.length} schemas in ${OUTPUT_DIR}`);
}
