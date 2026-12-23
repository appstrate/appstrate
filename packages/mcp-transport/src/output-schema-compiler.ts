// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The one JSON Schema engine of the package's `outputSchema` checks: the v2 SDK's validator (dialect
 * from `$schema`, 2020-12 when absent). One engine per schema, so a root `$id` never resolves to
 * another tool's schema.
 *
 * Two readings of it. {@link compileOutputSchema} is for a schema the platform wrote: everything it
 * says is checked. {@link boundedOutputValidator} is for a server's, which chose both the schema and
 * the value: it checks what a bounded amount of synchronous work can check, and accepts the rest.
 * MCP makes validating a server's `structuredContent` a SHOULD.
 */

import type { ClientOptions } from "@modelcontextprotocol/client";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { sanitiseSchema, UNBOUNDED_KEYWORDS } from "./sanitize.ts";
import { compiledBytes, evaluationsPerNode, type SchemaObject } from "./schema-cost.ts";

type OutputValidator = (value: unknown) => { valid: boolean; errorMessage?: string };

export type CompiledOutputSchema =
  { ok: true; validate: OutputValidator } | { ok: false; error: string };

/** Compile a schema the platform wrote, to check in full. */
export function compileOutputSchema(schema: Record<string, unknown>): CompiledOutputSchema {
  try {
    const validate = new AjvJsonSchemaValidator().getValidator(
      schema as Parameters<AjvJsonSchemaValidator["getValidator"]>[0],
    );
    return { ok: true, validate };
  } catch (err) {
    return { ok: false, error: (err instanceof Error ? err.message : String(err)).slice(0, 200) };
  }
}

/**
 * Evaluations one validation of a server's result may take: about 100 ms when all of them fail,
 * each reporting its error, and a few milliseconds when they pass.
 */
const MAX_OUTPUT_EVALUATIONS = 128_000;

/** Characters of a string a validator reads in the time of one evaluation. */
const CHARACTERS_PER_EVALUATION = 64;

const MAX_ERROR_LENGTH = 1_000;

/**
 * Keywords a server's schema is checked without: the ones sanitising removes, and `format`, whose
 * expressions are the engine's own but not all linear in the string.
 */
const UNCHECKED_KEYWORDS: ReadonlySet<string> = new Set([...UNBOUNDED_KEYWORDS, "format"]);

/**
 * The validator of a server's `outputSchema`. It never throws: a schema over a bound, or one the
 * engine does not compile, accepts every value.
 */
function boundedOutputValidator(schema: Record<string, unknown>): OutputValidator {
  const unchecked: OutputValidator = () => ({ valid: true });
  if (compiledBytes(schema) === Infinity) return unchecked;
  const checked = sanitiseSchema(schema, UNCHECKED_KEYWORDS) as SchemaObject;
  const evaluations = evaluationsPerNode(checked, UNCHECKED_KEYWORDS);
  if (evaluations === Infinity) return unchecked;
  const compiled = compileOutputSchema(checked);
  if (!compiled.ok) return unchecked;
  const maxSize = MAX_OUTPUT_EVALUATIONS / evaluations;
  return (value) => {
    if (exceedsSize(value, maxSize)) return { valid: true };
    const { valid, errorMessage } = compiled.validate(value);
    return valid ? { valid } : { valid, errorMessage: errorMessage?.slice(0, MAX_ERROR_LENGTH) };
  };
}

/** {@link boundedOutputValidator} as the SDK client takes it, for every schema the client compiles. */
export const serverOutputValidator: NonNullable<ClientOptions["jsonSchemaValidator"]> = {
  getValidator<T>(schema: Record<string, unknown>) {
    const validate = boundedOutputValidator(schema);
    return (value: unknown) => {
      const { valid, errorMessage } = validate(value);
      return valid
        ? { valid: true, data: value as T, errorMessage: undefined }
        : { valid: false, data: undefined, errorMessage: errorMessage ?? "invalid" };
    };
  },
};

/** Whether `value` holds more than `max` nodes, keys included, long strings counted by length. */
function exceedsSize(value: unknown, max: number): boolean {
  let size = 0;
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const node = pending.pop();
    size += 1;
    if (typeof node === "string") size += node.length / CHARACTERS_PER_EVALUATION;
    if (typeof node === "object" && node !== null) {
      const items: unknown[] = Array.isArray(node) ? node : Object.entries(node).flat();
      if (size + pending.length + items.length > max) return true;
      for (const item of items) pending.push(item);
    }
    if (size > max) return true;
  }
  return false;
}
