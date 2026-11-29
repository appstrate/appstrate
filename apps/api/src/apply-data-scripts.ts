// SPDX-License-Identifier: Apache-2.0

/**
 * The compose `appstrate-data-scripts` service: one-shot, after `appstrate-migrate`, before the
 * platform starts.
 *
 * With `MIGRATIONS_DATA_SCRIPTS=apply-disposable-data` — a deployment whose data is disposable (staging,
 * `docs/deployment/STAGING.md`), never production — applies every pending one-off data script of
 * `PENDING_DATA_SCRIPTS`, then fails unless none is left, so the platform never starts on them.
 * Unset, it exits at once: the platform's boot refuses on a pending script instead, naming it for
 * an operator who rehearses and runs it (`scripts/migration/README.md`). The scripts need the
 * platform's whole environment (`MODULES`, the encryption keys), so they load only when asked.
 */

const mode = process.env["MIGRATIONS_DATA_SCRIPTS"] ?? "";
if (mode === "") process.exit(0);
if (mode !== "apply-disposable-data") {
  process.stderr.write(
    `MIGRATIONS_DATA_SCRIPTS must be unset or \`apply-disposable-data\`, got \`${mode}\`\n`,
  );
  process.exit(1);
}
if (!process.env["DATABASE_URL"]) {
  process.stderr.write(
    "MIGRATIONS_DATA_SCRIPTS=apply-disposable-data requires DATABASE_URL (PostgreSQL)\n",
  );
  process.exit(1);
}

const { getErrorMessage } = await import("@appstrate/core/errors");
const { logger } = await import("./lib/logger.ts");
const { applyPendingDataScripts, assertNoPendingDataScripts } =
  await import("./lib/boot-guards/pending-data-scripts.ts");
try {
  await applyPendingDataScripts();
  await assertNoPendingDataScripts(null);
} catch (error) {
  logger.error("Data scripts not applied", { error: getErrorMessage(error) });
  process.exit(1);
}
logger.info("Data scripts complete: none pending");
process.exit(0);
