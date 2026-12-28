// SPDX-License-Identifier: Apache-2.0

/** PARITY: the keys `?fields=` accepts are the properties the spec gives a row of that list. */

import { describe, expect, it } from "bun:test";
import {
  INTEGRATION_LIST_FIELDS,
  MODEL_PROVIDER_REGISTRY_FIELDS,
} from "../../src/lib/projection-fields.ts";
import { RUN_LIST_FIELDS } from "../../src/lib/run-list-filters.ts";
import { buildOpenApiSpec } from "../../src/openapi/index.ts";
import { createOpenApiValidator } from "../helpers/openapi-validator.ts";

const spec = buildOpenApiSpec();

function rowProperties(path: string): string[] {
  const { schema } = (spec.paths as Record<string, any>)[path].get.responses["200"].content[
    "application/json"
  ];
  const list = createOpenApiValidator(spec).dereference(schema) as any;
  return Object.keys(list.properties.data.items.properties).sort();
}

describe("fields selectors", () => {
  for (const [path, fields] of [
    ["/api/runs", RUN_LIST_FIELDS],
    ["/api/integrations", INTEGRATION_LIST_FIELDS],
    ["/api/model-provider-credentials/registry", MODEL_PROVIDER_REGISTRY_FIELDS],
  ] as const) {
    it(`GET ${path} documents exactly the fields it can return`, () => {
      expect(rowProperties(path)).toEqual([...fields].sort());
    });
  }
});
