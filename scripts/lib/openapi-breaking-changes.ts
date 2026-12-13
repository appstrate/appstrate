// SPDX-License-Identifier: Apache-2.0

/**
 * Shared helper: the comparison engine of `bun run detect:breaking`
 * (`scripts/detect-breaking-changes.ts`).
 *
 * Lives here rather than inline in the gate so every rule is reachable from a test: the
 * gate builds its current document from the real source tree and has no seam for a
 * deliberately breaking one.
 */
import { OPERATION_VERBS, resolveRef } from "./openapi-pointer.ts";

// ═══════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════

interface Change {
  level: "breaking" | "info";
  message: string;
}

type Spec = Record<string, unknown>;
type PathsObj = Record<string, Record<string, unknown>>;

// ═══════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════

/** Dereference a schema — if it has $ref, resolve it. */
function deref(schema: Spec | undefined, spec: Spec): Spec | undefined {
  if (!schema) return undefined;
  if (typeof schema.$ref === "string") return resolveRef(spec, schema.$ref);
  return schema;
}

/** Extract a flat type string from a schema for comparison. */
function extractType(schema: Spec | undefined, spec: Spec): string {
  if (!schema) return "unknown";
  const s = deref(schema, spec);
  if (!s) return "unknown";

  if (typeof s.type === "string") return s.type;
  if (Array.isArray(s.type))
    return (s.type as string[])
      .filter((t) => t !== "null")
      .sort()
      .join("|");
  if (Array.isArray(s.anyOf)) {
    const types = (s.anyOf as Spec[])
      .map((v) => (typeof v.type === "string" ? v.type : ""))
      .filter((t) => t && t !== "null")
      .sort();
    return types.join("|") || "unknown";
  }
  if (Array.isArray(s.oneOf)) return "oneOf";
  if (s.allOf) return "allOf";
  return "unknown";
}

/** Get enum values from a schema as a sorted string set. */
function extractEnum(schema: Spec | undefined, spec: Spec): string[] | null {
  if (!schema) return null;
  const s = deref(schema, spec);
  if (!s) return null;
  if (Array.isArray(s.enum)) return [...(s.enum as string[])].map(String).sort();
  return null;
}

/** Get properties from a schema (resolving $ref and flattening `allOf`). */
function getProperties(schema: Spec | undefined, spec: Spec): Record<string, Spec> {
  if (!schema) return {};
  const s = deref(schema, spec);
  if (!s) return {};
  // `allOf` composes its members — merge each member's properties so a
  // response documented as `allOf: [$ref Resource, { runId }]` is seen to
  // carry every field, not zero. Later members win on key collisions.
  if (Array.isArray(s.allOf)) {
    let merged: Record<string, Spec> = {};
    for (const member of s.allOf as Spec[]) {
      merged = { ...merged, ...getProperties(member, spec) };
    }
    if (typeof s.properties === "object" && s.properties !== null) {
      merged = { ...merged, ...(s.properties as Record<string, Spec>) };
    }
    return merged;
  }
  // `oneOf`/`anyOf` unions: union the properties across every branch so a
  // field that exists in the current spec (in any branch) is visible to the
  // removed-field diff. This is an over-approximation of the "guaranteed"
  // property set — a field present in only one branch is not always present —
  // but it means dropping a field from all branches is still detected as a
  // removal instead of being silently invisible. Own `properties` (a union
  // can also carry shared top-level props) merge on top.
  const union = (Array.isArray(s.oneOf) && s.oneOf) || (Array.isArray(s.anyOf) && s.anyOf);
  if (union) {
    let merged: Record<string, Spec> = {};
    for (const member of union as Spec[]) {
      merged = { ...merged, ...getProperties(member, spec) };
    }
    if (typeof s.properties === "object" && s.properties !== null) {
      merged = { ...merged, ...(s.properties as Record<string, Spec>) };
    }
    return merged;
  }
  if (typeof s.properties !== "object" || s.properties === null) return {};
  return s.properties as Record<string, Spec>;
}

/** Get required fields from a schema (resolving $ref and flattening `allOf`/`oneOf`/`anyOf`). */
function getRequired(schema: Spec | undefined, spec: Spec): Set<string> {
  if (!schema) return new Set();
  const s = deref(schema, spec);
  if (!s) return new Set();
  if (Array.isArray(s.allOf)) {
    const required = new Set<string>();
    for (const member of s.allOf as Spec[]) {
      for (const key of getRequired(member, spec)) required.add(key);
    }
    if (Array.isArray(s.required)) for (const key of s.required as string[]) required.add(key);
    return required;
  }
  // `oneOf`/`anyOf` unions: mirror `getProperties` and union the required sets
  // across every branch — a field required in ANY branch is reported as
  // required for the union. This is the conservative choice for the
  // breaking-change gate: adding a required field to even one branch breaks the
  // clients that hit that branch, so unioning catches MORE breaking changes
  // (fewer false negatives) than intersecting would. Own top-level `required`
  // (a union can also carry shared required props) merges on top.
  const union = (Array.isArray(s.oneOf) && s.oneOf) || (Array.isArray(s.anyOf) && s.anyOf);
  if (union) {
    const required = new Set<string>();
    for (const member of union as Spec[]) {
      for (const key of getRequired(member, spec)) required.add(key);
    }
    if (Array.isArray(s.required)) for (const key of s.required as string[]) required.add(key);
    return required;
  }
  if (!Array.isArray(s.required)) return new Set();
  return new Set(s.required as string[]);
}

/** Get the Request Body Object of an operation (resolving a `#/components/requestBodies` $ref). */
function getRequestBody(operation: Spec, spec: Spec): Spec | undefined {
  return deref(operation.requestBody as Spec | undefined, spec);
}

/** Get the schema of every media type a request body accepts, keyed by media type. */
function getRequestBodySchemas(body: Spec, spec: Spec): Record<string, Spec> {
  const content = body.content as Record<string, Spec> | undefined;
  if (!content) return {};
  const schemas: Record<string, Spec> = {};
  for (const [mediaType, media] of Object.entries(content)) {
    const schema = deref(media?.schema as Spec | undefined, spec);
    if (schema) schemas[mediaType] = schema;
  }
  return schemas;
}

/** Get response schemas keyed by status code. */
function getResponses(operation: Spec): Record<string, Spec> {
  if (!operation.responses || typeof operation.responses !== "object") return {};
  return operation.responses as Record<string, Spec>;
}

/** Get the response body schema for a given response object. */
function getResponseBodySchema(response: Spec, spec: Spec): Spec | undefined {
  const content = response.content as Record<string, Spec> | undefined;
  if (!content) return undefined;
  const json = content["application/json"];
  if (!json) return undefined;
  return deref(json.schema as Spec | undefined, spec);
}

/**
 * Compare the Request Body Objects of one operation.
 *
 * `requestBody.required` is a contract of its own, separate from the schema's
 * `required` array: OpenAPI defaults it to `false`, and a server that turns it
 * on rejects every request sent WITHOUT a body. So an operation that gains a
 * required body, or whose body goes from optional to required, breaks every
 * existing client that sends none — even though no schema property changed
 * (seen on `POST /api/spaces/{id}/convert-to-team`, which gained `{ name }`
 * and was reported as "0 breaking"). The schema diff below only runs when both
 * sides carry a body, so it can never see that case.
 */
function compareRequestBodies(
  label: string,
  baselineOp: Spec,
  currentOp: Spec,
  baseline: Spec,
  current: Spec,
  changes: Change[],
): void {
  const baseBody = getRequestBody(baselineOp, baseline);
  const currBody = getRequestBody(currentOp, current);
  const baseBodyRequired = baseBody?.required === true;
  const currBodyRequired = currBody?.required === true;

  if (!baseBody && currBody) {
    changes.push(
      currBodyRequired
        ? {
            level: "breaking",
            message: `${label}: required request body added — a request without a body is now rejected`,
          }
        : { level: "info", message: `${label}: optional request body added` },
    );
    return;
  }
  if (baseBody && !currBody) {
    // Less strict: a body the server no longer reads is ignored, not rejected.
    changes.push({ level: "info", message: `${label}: request body removed` });
    return;
  }
  if (!baseBody || !currBody) return;

  if (!baseBodyRequired && currBodyRequired) {
    changes.push({
      level: "breaking",
      message: `${label}: request body changed from optional to required — a request without a body is now rejected`,
    });
  } else if (baseBodyRequired && !currBodyRequired) {
    changes.push({
      level: "info",
      message: `${label}: request body changed from required to optional`,
    });
  }

  // Schema diff per media type both sides accept. `application/json` keeps the
  // bare label; any other media type is named, so a required field added to a
  // `multipart/form-data` body is reported too, and says where.
  const baseSchemas = getRequestBodySchemas(baseBody, baseline);
  const currSchemas = getRequestBodySchemas(currBody, current);
  for (const [mediaType, baseReqSchema] of Object.entries(baseSchemas)) {
    const currReqSchema = currSchemas[mediaType];
    if (!currReqSchema) continue;
    const mediaLabel = mediaType === "application/json" ? label : `${label} (${mediaType})`;
    compareRequestSchema(mediaLabel, baseReqSchema, currReqSchema, baseline, current, changes);
  }
}

/** Compare one request body schema: new required fields, type changes, enum values. */
function compareRequestSchema(
  label: string,
  baseReqSchema: Spec,
  currReqSchema: Spec,
  baseline: Spec,
  current: Spec,
  changes: Change[],
): void {
  // New required fields in request body = breaking
  const baseRequired = getRequired(baseReqSchema, baseline);
  const currRequired = getRequired(currReqSchema, current);
  for (const field of currRequired) {
    if (!baseRequired.has(field)) {
      // Only breaking if the field didn't exist before (truly new required field)
      const baseProps = getProperties(baseReqSchema, baseline);
      if (!baseProps[field]) {
        changes.push({
          level: "breaking",
          message: `${label}: new required request field "${field}" added`,
        });
      } else {
        // Field existed but was optional, now required = breaking
        changes.push({
          level: "breaking",
          message: `${label}: request field "${field}" changed from optional to required`,
        });
      }
    }
  }

  // Compare property types in request body
  const baseProps = getProperties(baseReqSchema, baseline);
  const currProps = getProperties(currReqSchema, current);

  for (const [field, baseProp] of Object.entries(baseProps)) {
    const currProp = currProps[field];
    if (!currProp) continue; // Removing request fields is non-breaking (less strict)

    const baseType = extractType(baseProp, baseline);
    const currType = extractType(currProp, current);
    if (baseType !== currType && baseType !== "unknown" && currType !== "unknown") {
      changes.push({
        level: "breaking",
        message: `${label}: request field "${field}" type changed: ${baseType} -> ${currType}`,
      });
    }

    // Enum values removed in request
    const baseEnum = extractEnum(baseProp, baseline);
    const currEnum = extractEnum(currProp, current);
    if (baseEnum && currEnum) {
      const removed = baseEnum.filter((v) => !currEnum.includes(v));
      if (removed.length > 0) {
        changes.push({
          level: "breaking",
          message: `${label}: request field "${field}" enum values removed: ${removed.join(", ")}`,
        });
      }
      const added = currEnum.filter((v) => !baseEnum.includes(v));
      if (added.length > 0) {
        changes.push({
          level: "info",
          message: `${label}: request field "${field}" enum values added: ${added.join(", ")}`,
        });
      }
    }
  }

  // New optional request fields = info
  for (const field of Object.keys(currProps)) {
    if (!baseProps[field] && !currRequired.has(field)) {
      changes.push({
        level: "info",
        message: `${label}: new optional request field "${field}" added`,
      });
    }
  }
}

// ═══════════════════════════════════════════════════
// Comparison engine
// ═══════════════════════════════════════════════════

export function compareSpecs(baseline: Spec, current: Spec): Change[] {
  const changes: Change[] = [];

  const baselinePaths = (baseline.paths || {}) as PathsObj;
  const currentPaths = (current.paths || {}) as PathsObj;

  // 1. Check each baseline endpoint
  for (const [path, baselineMethods] of Object.entries(baselinePaths)) {
    const currentMethods = currentPaths[path];

    for (const method of OPERATION_VERBS) {
      const baselineOp = baselineMethods[method] as Spec | undefined;
      if (!baselineOp) continue;

      const label = `${method.toUpperCase()} ${path}`;

      // Endpoint removed?
      if (!currentMethods || !currentMethods[method]) {
        changes.push({ level: "breaking", message: `Endpoint removed: ${label}` });
        continue;
      }

      const currentOp = currentMethods[method] as Spec;

      compareRequestBodies(label, baselineOp, currentOp, baseline, current, changes);

      // Compare response status codes and schemas
      const baseResponses = getResponses(baselineOp);
      const currResponses = getResponses(currentOp);

      for (const statusCode of Object.keys(baseResponses)) {
        if (!currResponses[statusCode]) {
          changes.push({
            level: "breaking",
            message: `${label}: response status code ${statusCode} removed`,
          });
          continue;
        }

        // Compare response body properties
        const baseRespSchema = getResponseBodySchema(baseResponses[statusCode] as Spec, baseline);
        const currRespSchema = getResponseBodySchema(currResponses[statusCode] as Spec, current);

        if (baseRespSchema && currRespSchema) {
          const baseProps = getProperties(baseRespSchema, baseline);
          const currProps = getProperties(currRespSchema, current);

          for (const [field, baseProp] of Object.entries(baseProps)) {
            if (!currProps[field]) {
              changes.push({
                level: "breaking",
                message: `${label}: response field "${field}" removed from ${statusCode} response`,
              });
              continue;
            }

            const baseType = extractType(baseProp, baseline);
            const currType = extractType(currProps[field], current);
            if (baseType !== currType && baseType !== "unknown" && currType !== "unknown") {
              changes.push({
                level: "breaking",
                message: `${label}: response field "${field}" type changed in ${statusCode}: ${baseType} -> ${currType}`,
              });
            }

            // Enum values removed in response
            const baseEnum = extractEnum(baseProp, baseline);
            const currEnum = extractEnum(currProps[field], current);
            if (baseEnum && currEnum) {
              const removed = baseEnum.filter((v) => !currEnum.includes(v));
              if (removed.length > 0) {
                changes.push({
                  level: "breaking",
                  message: `${label}: response field "${field}" enum values removed in ${statusCode}: ${removed.join(", ")}`,
                });
              }
            }
          }

          // New response fields = info
          for (const field of Object.keys(currProps)) {
            if (!baseProps[field]) {
              changes.push({
                level: "info",
                message: `${label}: new response field "${field}" added to ${statusCode} response`,
              });
            }
          }
        }
      }

      // New response status codes = info
      for (const statusCode of Object.keys(currResponses)) {
        if (!baseResponses[statusCode]) {
          changes.push({
            level: "info",
            message: `${label}: new response status code ${statusCode} added`,
          });
        }
      }
    }
  }

  // 2. New endpoints = info
  for (const [path, currentMethods] of Object.entries(currentPaths)) {
    const baselineMethods = baselinePaths[path];

    for (const method of OPERATION_VERBS) {
      if (!(currentMethods as Record<string, unknown>)[method]) continue;

      if (!baselineMethods || !(baselineMethods as Record<string, unknown>)[method]) {
        changes.push({
          level: "info",
          message: `New endpoint: ${method.toUpperCase()} ${path}`,
        });
      }
    }
  }

  return changes;
}
