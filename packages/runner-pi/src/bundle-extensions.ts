// SPDX-License-Identifier: Apache-2.0

/**
 * prepareBundleForPi — materialises the skill members of a {@link Bundle} on disk (`.pi/skills/`).
 *
 * Tools are not registered here: the harness tools `output` and
 * `publish_file` are registered by `PiRunner`, the platform tools (`log`, `note`, …) are served
 * by the `@appstrate/platform` integration.
 *
 * Used by `apps/cli/src/commands/run.ts`, the public CLI runner (it uses a
 * temp dir as workspace).
 *
 * Idempotent on `workspaceDir`: safe to call against an existing
 * workspace — files are overwritten, directories created with
 * `{ recursive: true }`.
 */

import * as path from "node:path";
import * as fs from "node:fs/promises";
import type { Bundle } from "@appstrate/afps-runtime/bundle";
import { PI_SKILLS_DIR, bundleSkillMembers } from "@appstrate/afps-runtime/bundle";

export interface PrepareBundleOptions {
  workspaceDir: string;
}

/** A bundle member as the workspace holds it: its directory and its files, workspace-relative. */
export interface BundleWorkspaceMember {
  dir: string;
  files: Array<{ path: string; bytes: Uint8Array }>;
}

export function bundleWorkspaceMembers(bundle: Bundle): BundleWorkspaceMember[] {
  return bundleSkillMembers(bundle).map(({ packageId, pkg }) => {
    const dir = `${PI_SKILLS_DIR}/${packageId}`;
    const files: BundleWorkspaceMember["files"] = [];
    for (const [relative, bytes] of pkg.files) {
      if (NOT_MATERIALISED.has(relative)) continue;
      if (!relative || relative.endsWith("/")) continue;
      files.push({ path: `${dir}/${relative}`, bytes });
    }
    return { dir, files };
  });
}

/**
 * Write the bundle's members into `opts.workspaceDir` ({@link bundleWorkspaceMembers}).
 * A member's directory is always created, even for a member whose only file
 * is its manifest, so a materialised member always has its directory.
 */
export async function prepareBundleForPi(
  bundle: Bundle,
  opts: PrepareBundleOptions,
): Promise<void> {
  for (const member of bundleWorkspaceMembers(bundle)) {
    await fs.mkdir(path.join(opts.workspaceDir, member.dir), { recursive: true });
    for (const file of member.files) {
      const target = path.join(opts.workspaceDir, file.path);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, file.bytes);
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The runtime reads the manifest from the bundle; `RECORD` is a packaging artefact. */
const NOT_MATERIALISED: ReadonlySet<string> = new Set(["RECORD", "manifest.json"]);
