// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The one JSON Schema engine of the package's `outputSchema` checks: Ajv, in the dialect `$schema`
 * declares (2020-12 when absent). One engine per schema, so a root `$id` never resolves to another
 * tool's schema.
 *
 * Two readings of it. {@link compileOutputSchema} is for a schema the platform wrote: everything it
 * says is checked. {@link serverOutputValidator} is for a server's, which chose both the schema and
 * the value: it checks what a bounded amount of synchronous work can check, and accepts the rest.
 * MCP makes validating a server's `structuredContent` a SHOULD.
 */

import type { ClientOptions } from "@modelcontextprotocol/client";
import { AJV_FORMATS_OPTIONS } from "@appstrate/core/ajv";
import { Ajv } from "ajv";
import { Ajv2019 } from "ajv/dist/2019.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsImport from "ajv-formats";
import { sanitiseSchema, UNBOUNDED_KEYWORDS } from "./sanitize.ts";
import { compiledBytes, evaluationsPerNode, type SchemaObject } from "./schema-cost.ts";

type OutputValidator = (value: unknown) => { valid: boolean; errorMessage?: string };

export type CompiledOutputSchema =
  { ok: true; validate: OutputValidator } | { ok: false; error: string };

// Typed for whichever Ajv copy `ajv-formats` resolves; without its keywords, it only adds formats.
const addFormats = addFormatsImport as unknown as <T>(ajv: T, options: { keywords: false }) => T;

/** The dialects the v2 SDK's own validator reads. Draft-07 only adds keywords to draft-06. */
const DIALECTS = {
  "draft/2020-12": Ajv2020,
  "draft/2019-09": Ajv2019,
  "draft-07": Ajv,
  "draft-06": Ajv,
};

function engineFor({ $schema: declared }: Record<string, unknown>): Ajv | Ajv2019 | Ajv2020 {
  const dialect =
    typeof declared === "string"
      ? /^https?:\/\/json-schema\.org\/(.+)\/schema#?$/.exec(declared)?.[1]
      : "draft/2020-12";
  if (dialect === undefined || !Object.hasOwn(DIALECTS, dialect)) {
    throw new Error(`unsupported dialect ${JSON.stringify(declared)}`);
  }
  const ajv = new DIALECTS[dialect as keyof typeof DIALECTS]({
    strict: false,
    validateSchema: false,
    logger: false,
    // Its passes over the generated code, and the code it writes for a list instead of a loop, take
    // the square of what the schema holds.
    code: { optimize: false },
    loopRequired: 1,
    loopEnum: 1,
  });
  return addFormats(ajv, AJV_FORMATS_OPTIONS);
}

/** Compile a schema the platform wrote, to check in full up to its first fault. */
export function compileOutputSchema(schema: Record<string, unknown>): CompiledOutputSchema {
  try {
    const ajv = engineFor(schema);
    // Ajv's own `$async` would answer a promise, truthy, whose rejection nobody handles.
    const validate = ajv.compile({ ...schema, $async: undefined });
    return {
      ok: true,
      validate: (value) =>
        validate(value)
          ? { valid: true }
          : { valid: false, errorMessage: ajv.errorsText(validate.errors) },
    };
  } catch (err) {
    return { ok: false, error: (err instanceof Error ? err.message : String(err)).slice(0, 200) };
  }
}

/**
 * Evaluations one validation of a server's result may take: at most about 25 ms, whether they pass
 * or, up to the first error, fail.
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

/** A server's schema, reduced to the keywords it is checked with. */
export function checkedSchema(schema: SchemaObject): SchemaObject {
  return sanitiseSchema(schema, UNCHECKED_KEYWORDS) as SchemaObject;
}

/**
 * The validator of a server's `outputSchema`. It never throws: a schema over a bound, or one the
 * engine does not compile, accepts every value.
 */
function boundedOutputValidator(schema: Record<string, unknown>): OutputValidator {
  const unchecked: OutputValidator = () => ({ valid: true });
  if (compiledBytes(schema) === Infinity) return unchecked;
  const checked = checkedSchema(schema);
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

/** Compiled once per schema object: the client asks for one again on every call of the tool. */
const serverValidators = new WeakMap<object, OutputValidator>();

/** {@link boundedOutputValidator} as the SDK client takes it, for every schema the client compiles. */
export const serverOutputValidator: NonNullable<ClientOptions["jsonSchemaValidator"]> = {
  getValidator<T>(schema: Record<string, unknown>) {
    const validate = serverValidators.get(schema) ?? boundedOutputValidator(schema);
    serverValidators.set(schema, validate);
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
