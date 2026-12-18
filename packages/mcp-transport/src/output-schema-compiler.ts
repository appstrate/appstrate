// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * How a client of this package compiles a tool's `outputSchema`: with the v2 client SDK's
 * validator, which picks the JSON Schema dialect from `$schema` (2020-12 when absent, SEP-1613).
 * The modern session, the legacy session and the judgment of a relayed definition
 * (`exposeTool`) compile with it, so a definition judged compilable compiles in the agent's client
 * and in the upstream session alike.
 */

import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";

type OutputValidator = (value: unknown) => { valid: boolean; errorMessage?: string };

/** A compiled `outputSchema`, or why it does not compile (the engine's message, cut to 200 characters). */
export type CompiledOutputSchema =
  { ok: true; validate: OutputValidator } | { ok: false; error: string };

/**
 * A compiler with an engine of its own: compiled schemas stay in it, so one per session (or per
 * process for a short-lived one) bounds what it holds.
 */
export function createOutputSchemaCompiler(): (
  schema: Record<string, unknown>,
) => CompiledOutputSchema {
  const validator = new AjvJsonSchemaValidator();
  return (schema) => {
    try {
      const validate = validator.getValidator(
        schema as Parameters<AjvJsonSchemaValidator["getValidator"]>[0],
      );
      return { ok: true, validate };
    } catch (err) {
      return { ok: false, error: (err instanceof Error ? err.message : String(err)).slice(0, 200) };
    }
  };
}
