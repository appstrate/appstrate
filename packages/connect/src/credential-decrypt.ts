// Copyright 2025-2026 Appstrate
// SPDX-License-Identifier: Apache-2.0

/**
 * Credential-envelope decryption helpers — the ONLY connect-side functions
 * that read the master encryption keyring (`./encryption.ts` → `@appstrate/env`
 * → `CONNECTION_ENCRYPTION_KEY`).
 *
 * Deliberately split out of `integration-credentials.ts`, whose types the
 * sidecar imports: keeping these decryptors here means the sidecar's runtime
 * graph never references `encryption.ts`/`@appstrate/env` and never carries
 * code that reads the master key. Platform-only: the sidecar receives the
 * decrypted fields and their rendered delivery plans.
 */

import { decryptCredentialEnvelope } from "./encryption.ts";
import { toCredentialStringMap } from "./integration-credentials.ts";

/**
 * Decrypt a `credentials_encrypted` blob and project its **injectable
 * outputs** to a flat `Record<string, string>` (`toCredentialStringMap`:
 * non-string values JSON-encoded, null/absent left out).
 *
 * Read wherever the platform needs the credentials as a string map: the
 * credential resolvers (header injection, `{$credential.<field>}` templates)
 * and the token refresh. Returns only
 * the `outputs` plane of the structured envelope (spec §4.6) — bootstrap
 * `inputs` (login secrets) are NEVER returned here, so the injection path
 * can never reference them. Throws on decryption failure (key rotation
 * issue, corrupted ciphertext, or non-v2 credential blob).
 */
export function decryptCredentialsToStringMap(ciphertext: string): Record<string, string> {
  return toCredentialStringMap(decryptCredentialEnvelope(ciphertext).outputs);
}

/**
 * Decrypt a `credentials_encrypted` blob and project its **bootstrap
 * inputs** to a flat `Record<string, string>` (spec §4.6), by the same
 * `toCredentialStringMap` rule the connect run applies to the first login.
 * Returns `{}` for envelopes persisted without `persistLoginSecret`. The ONLY caller is
 * the run-start spawn resolver, which needs the login secret to re-bootstrap
 * an expired session — the injection path must never call this.
 */
export function decryptCredentialInputsToStringMap(ciphertext: string): Record<string, string> {
  return toCredentialStringMap(decryptCredentialEnvelope(ciphertext).inputs);
}
