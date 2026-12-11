// SPDX-License-Identifier: Apache-2.0

/**
 * Credential broker split (FIRECRACKER_CREDENTIAL_BROKER=mmds).
 *
 * Pure function: given the sidecar env a sandbox would otherwise carry
 * wholesale on the config drive, it moves the KNOWN-SECRET keys into an
 * MMDS payload the daemon serves in-memory (see the engine's boot →
 * PUT /mmds) and leaves every non-secret key on the drive. The guest
 * supervisor fetches the MMDS payload at boot and merges it back over the
 * drive map (see guest/supervisor.ts).
 *
 * Why a split, not a wholesale move: the drive still carries the
 * sandbox's non-secret configuration (URLs, ids, feature flags) — only
 * secrets need the in-memory path.
 *
 * A known secret NEVER falls back onto the drive. When the serialized
 * payload exceeds Firecracker's default 50 KiB store, the engine raises
 * the VMM's store/API payload limits at spawn
 * (`--mmds-size-limit` / `--http-api-max-payload-size`) up to
 * FIRECRACKER_MMDS_MAX_BYTES, and FAIL-CLOSES the start beyond that
 * ceiling — silently degrading a known secret to at-rest storage is worse
 * than failing the start loudly.
 *
 * No I/O here — the caller PUTs the payload.
 */

/**
 * Firecracker's MMDS data store is bounded by `--mmds-size-limit`, which
 * defaults to `--http-api-max-payload-size` = 51200 bytes when neither is
 * set. The stored blob is exactly the JSON we PUT; payloads above this
 * default make the orchestrator pass both flags explicitly.
 */
export const MMDS_STORE_LIMIT_BYTES = 51_200;

/**
 * Headroom added on top of the serialized payload when sizing the VMM's
 * store: the V2 session-token bookkeeping shares the same HTTP payload
 * budget, and Firecracker's internal representation is not byte-identical
 * to our serialized JSON. A conservative margin so a payload that
 * unit-fits also fits live.
 */
export const MMDS_SAFETY_MARGIN_BYTES = 4_096;

/**
 * Sidecar-env keys that carry secrets (run token, control-port bearer,
 * per-integration spawn env with live credentials, cookie-session logins
 * and the key their captured result is encrypted with, the outbound proxy
 * URL — it can embed `user:pass@host` credentials).
 * Everything else in the sidecar env is non-secret configuration.
 *
 * Coverage-enforced: test/unit/credential-classification.test.ts fails
 * whenever the sidecar env builder emits a key not classified here or
 * there.
 */
export const SIDECAR_SECRET_KEYS: readonly string[] = [
  "RUN_TOKEN",
  // The sidecar control-port bearer. Whoever holds it drives the sandbox's
  // tools with the run's connections — it must not sit at rest on the
  // config drive.
  "SIDECAR_AUTH_TOKEN",
  "CONNECT_LOGIN_JSON",
  // The AES key a connect run encrypts its captured credential bundle with.
  "CONNECT_RESULT_KEY",
  "INTEGRATIONS_TO_SPAWN_JSON",
  "PROXY_URL",
];

/** MMDS store contents (snake_case wire — the guest supervisor reads these). */
export interface MmdsPayload {
  sidecar_env: Record<string, string>;
}

interface CredentialSplit {
  /** Sidecar env for the config drive — the input minus the brokered secrets. */
  driveSidecarEnv: Record<string, string>;
  /** Secrets served in-memory via MMDS. */
  mmdsPayload: MmdsPayload;
}

/** Serialized byte length of the MMDS payload as it will be PUT. */
export function mmdsPayloadBytes(payload: MmdsPayload): number {
  return Buffer.byteLength(JSON.stringify(payload));
}

/**
 * Split the sidecar env into a config-drive part and an MMDS part.
 * Known-secret keys move to MMDS unconditionally; non-secret keys never
 * enter MMDS. Capacity enforcement is the caller's job (see the module
 * doc-comment) — this function never moves a secret back to the drive.
 */
export function splitCredentials(sidecarEnv: Record<string, string>): CredentialSplit {
  const driveSidecarEnv = { ...sidecarEnv };
  const payload: MmdsPayload = { sidecar_env: {} };
  for (const key of SIDECAR_SECRET_KEYS) {
    if (key in driveSidecarEnv) {
      payload.sidecar_env[key] = driveSidecarEnv[key] as string;
      delete driveSidecarEnv[key];
    }
  }
  return { driveSidecarEnv, mmdsPayload: payload };
}
