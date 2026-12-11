// SPDX-License-Identifier: Apache-2.0

import { envSchema } from "@appstrate/env";
import { SIDECAR_OPERATOR_ENV_KEYS } from "@appstrate/runner-pi";

/**
 * Keys platform code reads straight from `process.env`, outside the schema.
 * `AUTH_FAST_TEST_HASH` is set by `test/setup/preload.ts` and read by
 * `packages/db/src/auth.ts` to swap in a fast password hasher outside production.
 * `MIGRATIONS_DATA_SCRIPTS` is read by the compose `appstrate-data-scripts` service (`apps/api/src/apply-data-scripts.ts`), not by boot.
 * `SIDECAR_MAX_REQUEST_BODY_BYTES` is read at module init by `@appstrate/afps-runtime/resolvers`
 * (`http-call-core.ts`), the request-body cap of the `api_call` the platform serves.
 */
const DIRECT_READ_ENV_KEYS = [
  "AUTH_FAST_TEST_HASH",
  "MIGRATIONS_DATA_SCRIPTS",
  "SIDECAR_MAX_REQUEST_BODY_BYTES",
] as const;

/**
 * Every environment key the platform itself consumes: the schema keys, the
 * operator keys forwarded into sidecar containers, and the direct reads above.
 * Infra keys are known to `findUnreadEnvKeys` without defining a namespace.
 * Logger-free, so a test can import it without validating the env.
 */
export function platformReadEnvKeys(): ReadonlySet<string> {
  return new Set([
    ...Object.keys(envSchema.shape),
    ...SIDECAR_OPERATOR_ENV_KEYS,
    ...DIRECT_READ_ENV_KEYS,
  ]);
}
