// SPDX-License-Identifier: Apache-2.0

/**
 * OAuth model provider pairing cleanup.
 *
 * Periodically deletes rows from `model_provider_pairings` whose
 * `expires_at` is more than a grace window in the past (see
 * `cleanupExpiredPairings`). Pure table-bloat janitor, unrelated to token refresh.
 */

import { logger } from "../../lib/logger.ts";
import type { PeriodicJob } from "../../lib/periodic-job.ts";
import { getErrorMessage } from "@appstrate/core/errors";
import { cleanupExpiredPairings } from "./pairings.ts";

async function runPairingCleanup(): Promise<void> {
  const startedAt = Date.now();
  try {
    const deleted = await cleanupExpiredPairings();
    logger.info("oauth_model_pairing_cleanup_done", {
      deleted,
      durationMs: Date.now() - startedAt,
    });
  } catch (err) {
    logger.error("oauth_model_pairing_cleanup_failed", {
      error: getErrorMessage(err),
      durationMs: Date.now() - startedAt,
    });
  }
}

export const pairingCleanupJob: PeriodicJob = {
  name: "oauth-model-pairing-cleanup",
  schedulerId: "oauth-model-pairing-cleanup",
  // Pairings have a 5-minute TTL + a 1-hour grace window before deletion, so a
  // 15-minute sweep keeps the table tail bounded without thrashing.
  cron: "*/15 * * * *",
  run: runPairingCleanup,
};
