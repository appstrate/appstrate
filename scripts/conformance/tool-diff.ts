// SPDX-License-Identifier: Apache-2.0

/**
 * Shared tool-parity set diff, used by both the local (`source.kind: local`) and
 * remote (`source.kind: remote`) integration handlers.
 *
 * Two directions:
 *   - declared ⊄ provided → FAIL. The manifest names a tool the server does
 *     not expose (typo, or upstream removed it). Always a hard failure.
 *   - provided ⊄ declared → FAIL, also under `allow_undeclared_tools: true`:
 *     that flag lets an agent name a tool of a server whose version we do not
 *     know, it does not excuse a catalog nobody updates.
 */

import type { Finding } from "./types.ts";

interface DiffOptions {
  /** Check name stamped on each finding. */
  check: string;
}

export function diffToolSets(
  packageId: string,
  declared: string[],
  provided: string[],
  options: DiffOptions,
): Finding[] {
  const findings: Finding[] = [];
  const providedSet = new Set(provided);
  const declaredSet = new Set(declared);

  for (const name of declared) {
    if (!providedSet.has(name)) {
      findings.push({
        packageId,
        check: options.check,
        severity: "fail",
        message: `declared tool "${name}" is not exposed by the server`,
      });
    }
  }
  for (const name of provided) {
    if (!declaredSet.has(name)) {
      findings.push({
        packageId,
        check: options.check,
        severity: "fail",
        message: `server exposes undeclared tool "${name}" (add it to the manifest)`,
      });
    }
  }
  return findings;
}
