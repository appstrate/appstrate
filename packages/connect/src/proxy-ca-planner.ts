// Copyright 2025-2026 Appstrate
// SPDX-License-Identifier: Apache-2.0

/**
 * Per-run certificate authority of the sidecar's HTTPS MITM listeners.
 *
 * Validates the request and the PEMs around an injected {@link CertGenerator}:
 * the X.509 encoding is the sidecar's (`createOpensslCertGenerator`,
 * `sandbox/sidecar/ca-cert-openssl.ts`). The CA signs one leaf per upstream
 * host (`sandbox/sidecar/integration-cert-minter.ts`).
 */

/** The CA's certificate, trusted by the run's runners, and its private key. */
export interface CaGenerationOutput {
  caCertPem: string;
  caKeyPem: string;
}

export interface CaGenerationRequest {
  /** Run id, named in the certificate's subject. */
  runId: string;
  /** Validity window in seconds. */
  notAfterSeconds: number;
}

/** Pluggable encoder. Tests inject a stub; the sidecar wires openssl. */
export type CertGenerator = (req: CaGenerationRequest) => Promise<CaGenerationOutput>;

export interface CaBundle {
  pems: CaGenerationOutput;
  /** ISO-8601 timestamp the CA expires (informational). */
  notAfter: string;
}

export interface PlanCaBundleOptions {
  runId: string;
  /** Validity in seconds (default 3600). */
  notAfterSeconds?: number;
  generator: CertGenerator;
  /** Injectable clock for `notAfter`. */
  now?: () => Date;
}

/**
 * Mint a run's CA. Throws when `runId` is empty or holds a character that would
 * break the certificate's subject (whitespace, `/`), and when the generator
 * returns a malformed PEM.
 */
export async function planCaBundle(options: PlanCaBundleOptions): Promise<CaBundle> {
  if (!options.runId || /[\s/]/.test(options.runId)) {
    throw new Error(
      `planCaBundle: runId must be a non-empty path-safe string (got '${options.runId}')`,
    );
  }
  const notAfterSeconds = options.notAfterSeconds ?? 3600;
  const now = (options.now ?? (() => new Date()))();

  const pems = await options.generator({ runId: options.runId, notAfterSeconds });
  assertPem(pems.caCertPem, "caCertPem", "CERTIFICATE");
  assertPem(pems.caKeyPem, "caKeyPem", "PRIVATE KEY");

  return { pems, notAfter: new Date(now.getTime() + notAfterSeconds * 1000).toISOString() };
}

// ─────────────────────────────────────────────
// Internals
// ─────────────────────────────────────────────

function assertPem(value: string, fieldName: string, kind: string): void {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`planCaBundle: ${fieldName} is missing`);
  }
  if (!value.includes(`-----BEGIN ${kind}-----`)) {
    throw new Error(`planCaBundle: ${fieldName} is missing the '-----BEGIN ${kind}-----' marker`);
  }
}
