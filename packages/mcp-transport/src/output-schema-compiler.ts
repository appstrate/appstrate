// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The one JSON Schema engine of the package's `outputSchema` checks: the v2 SDK's validator (dialect
 * from `$schema`, 2020-12 when absent). One engine per schema, so a root `$id` never resolves to
 * another tool's schema.
 */

import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";

type OutputValidator = (value: unknown) => { valid: boolean; errorMessage?: string };

/** A compiled `outputSchema`, or why it does not compile (the engine's message, cut to 200 characters). */
export type CompiledOutputSchema =
  { ok: true; validate: OutputValidator } | { ok: false; error: string };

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
