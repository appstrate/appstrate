// SPDX-License-Identifier: Apache-2.0

/**
 * Inline-manifest validation — applied BEFORE inserting a shadow package row.
 *
 * Layers:
 *   1. Cheap UTF-8 byte caps on the raw payload (manifest JSON + prompt).
 *   2. `validateManifest()` from `@appstrate/core/validation` — full AFPS
 *      structural validation, dispatched by `type` field.
 *   3. The interaction extension, judged as the creation of a saved agent judges it.
 *   4. Inline-specific caps: `deps.skills` count.
 *
 * Pure function — no DB, no env lookup. Caller passes the limits.
 *
 * The inline-run surface is described in `apps/api/src/routes/runs.ts`
 * (`POST /api/runs/inline`) and its OpenAPI path; there is no `docs/specs/`
 * directory in this repo.
 */

import {
  findInvalidInteractionMeta,
  findUnknownInteractionMembers,
} from "@appstrate/core/agent-message";
import { findUndeclaredMessageField, validateManifest } from "@appstrate/core/validation";
import type { Manifest } from "@appstrate/core/validation";
import { extractSkillIdsFromManifest } from "./../lib/manifest-utils.ts";
import type { InlineRunLimits } from "./run-limits.ts";

interface InlineManifestValidationResult {
  valid: boolean;
  errors: string[];
  manifest?: Manifest;
  /** Canonical JSON of the accepted manifest (used for byte-accurate hashing). */
  canonicalManifestJson?: string;
}

interface InlineManifestValidationInput {
  manifest: unknown;
  prompt: unknown;
  limits: InlineRunLimits;
}

/** Validate an inline manifest + prompt against the configured caps. */
export function validateInlineManifest(
  input: InlineManifestValidationInput,
): InlineManifestValidationResult {
  const { limits } = input;
  const errors: string[] = [];

  // --- 1. Prompt type + size (UTF-8 bytes, matches manifest_bytes) ---
  // Distinguish "missing" from "wrong type", and detect the common LLM
  // mistake of nesting the prompt inside the manifest (AFPS agents ship a
  // prompt.md, so models naturally put it there) — a bare "must be a string"
  // sends callers chasing phantom causes instead of moving the field.
  if (typeof input.prompt !== "string") {
    const nested =
      input.manifest &&
      typeof input.manifest === "object" &&
      !Array.isArray(input.manifest) &&
      typeof (input.manifest as Record<string, unknown>).prompt === "string";
    if (nested) {
      errors.push(
        "prompt: found inside `manifest` — move it to the top-level `prompt` field, alongside `manifest`",
      );
    } else if (input.prompt === undefined) {
      errors.push("prompt: missing (required top-level field, alongside `manifest`)");
    } else {
      errors.push("prompt: must be a string");
    }
  } else {
    const promptByteLength = Buffer.byteLength(input.prompt, "utf8");
    if (promptByteLength > limits.prompt_bytes) {
      errors.push(`prompt: exceeds max size (${promptByteLength} > ${limits.prompt_bytes} bytes)`);
    }
  }

  // --- 2. Manifest must be a plain object ---
  if (!input.manifest || typeof input.manifest !== "object" || Array.isArray(input.manifest)) {
    errors.push("manifest: must be a JSON object");
    return { valid: false, errors };
  }

  // --- 3. Byte cap on the raw manifest ---
  const canonical = JSON.stringify(input.manifest);
  const byteLength = Buffer.byteLength(canonical, "utf8");
  if (byteLength > limits.manifest_bytes) {
    errors.push(`manifest: exceeds max size (${byteLength} > ${limits.manifest_bytes} bytes)`);
  }

  // --- 4. Structural AFPS validation (dispatches by `type` field) ---
  // On failure we record the errors but continue — dep-count and URI caps
  // read the raw manifest shape and don't need the parsed result, so surfacing
  // them alongside structural errors gives callers a single-round-trip view.
  const structural = validateManifest(input.manifest);
  if (!structural.valid) {
    for (const e of structural.errors) errors.push(`manifest.${e}`);
  }
  for (const { path, message } of [
    ...findUndeclaredMessageField(input.manifest),
    ...findInvalidInteractionMeta(input.manifest),
    ...findUnknownInteractionMembers(input.manifest),
  ]) {
    errors.push(`manifest.${path.join(".")}: ${message}`);
  }

  const manifest = structural.valid ? (structural.manifest as Manifest) : undefined;

  // --- 5. Dependency count caps ---
  // `extractSkillIdsFromManifest` is defensive (it routes every read through
  // `asRecord`) so this call should never throw on malformed input. The
  // try/catch is belt-and-suspenders: if a future refactor relaxes the
  // helper's tolerance, a malformed `dependencies` payload still surfaces a
  // structured error instead of bubbling a TypeError to the request handler.
  let skillIds: string[] = [];
  try {
    skillIds = extractSkillIdsFromManifest((manifest ?? input.manifest) as Partial<Manifest>);
  } catch {
    errors.push("manifest.dependencies: malformed shape");
  }
  if (skillIds.length > limits.max_skills) {
    errors.push(
      `manifest.dependencies.skills: too many (${skillIds.length} > ${limits.max_skills})`,
    );
  }

  if (errors.length > 0 || !manifest) {
    return { valid: false, errors };
  }

  return { valid: true, errors: [], manifest, canonicalManifestJson: canonical };
}
