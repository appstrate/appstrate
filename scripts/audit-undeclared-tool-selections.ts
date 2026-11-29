// SPDX-License-Identifier: Apache-2.0

/**
 * Pre-deploy audit CLI for the closed remote tool catalog.
 *
 *   bun scripts/audit-undeclared-tool-selections.ts           # human table
 *   bun scripts/audit-undeclared-tool-selections.ts --json    # machine
 *
 * Read-only. A MEASUREMENT, not a gate: always exits 0. It counts the agent artifacts that select
 * a tool a closed remote catalog does not declare (unusable until approved after deploy), and the
 * tools servers list that no package declares (from the recorded snapshots — a table this release
 * creates, so that half reports itself as skipped on a pre-deploy database and runs after the deploy).
 *
 * All logic lives in the service so it resolves its deps and stays testable —
 * same split as `scripts/audit-empty-integration-selections.ts`.
 */

import { closeDb } from "@appstrate/db/client";
import { auditUndeclaredToolSelections } from "../apps/api/src/services/audit-undeclared-tool-selections.ts";

const asJson = process.argv.includes("--json");
const { selections, undeclaredListed, snapshotTable } = await auditUndeclaredToolSelections();
await closeDb();

if (asJson) {
  process.stdout.write(
    JSON.stringify({ selections, undeclaredListed, snapshotTable }, null, 2) + "\n",
  );
} else {
  if (selections.length === 0) {
    process.stdout.write(
      "No agent artifact selects an undeclared tool of a closed remote catalog.\n",
    );
  } else {
    process.stdout.write(
      `${selections.length} selection(s) of undeclared tools (lost until approved after deploy):\n\n`,
    );
    for (const s of selections) {
      process.stdout.write(
        `  ${s.packageId} [${s.artifact}] -> ${s.integrationId} (org ${s.orgId})\n` +
          `    tools: ${s.tools.join(", ")}\n` +
          `    ${s.activeIn.length > 0 ? `active in ${s.activeIn.join(", ")}` : "not active in any space"}\n`,
      );
    }
  }

  process.stdout.write("\n");
  if (!snapshotTable) {
    process.stdout.write(
      "No snapshot table yet: the half on tools servers list runs after the deploy.\n",
    );
  } else if (undeclaredListed.length === 0) {
    process.stdout.write(
      "No undeclared tool listed by a server. Empty is normal before the first deploy:\n" +
        "snapshots are recorded once a remote integration has been listed.\n",
    );
  } else {
    process.stdout.write(
      `${undeclaredListed.length} (org, integration) pair(s) list undeclared tools:\n\n`,
    );
    const distinctByIntegration = new Map<string, Set<string>>();
    for (const l of undeclaredListed) {
      process.stdout.write(
        `  ${l.integrationId}${l.system ? " [system]" : ""} (org ${l.orgId}): ${l.count} undeclared\n` +
          `    ${l.tools.join(", ")}\n`,
      );
      const set = distinctByIntegration.get(l.integrationId) ?? new Set<string>();
      for (const t of l.tools) set.add(t);
      distinctByIntegration.set(l.integrationId, set);
    }
    process.stdout.write("\nDistinct undeclared tools per integration, across orgs:\n");
    for (const [id, set] of distinctByIntegration) process.stdout.write(`  ${id}: ${set.size}\n`);
  }
}

// Not `process.exit`: Bun drops queued pipe writes on it.
process.exitCode = 0;
