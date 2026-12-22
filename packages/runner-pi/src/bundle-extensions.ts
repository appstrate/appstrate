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
import type { Bundle, BundlePackage, PackageIdentity } from "@appstrate/afps-runtime/bundle";
import { PI_SKILLS_DIR, parsePackageIdentity } from "@appstrate/afps-runtime/bundle";

export interface PrepareBundleOptions {
  workspaceDir: string;
}

/** Where a workspace's skills live: `{workspaceDir}/.pi/skills/<packageId>/`. */
export function piSkillsDir(workspaceDir: string): string {
  return path.join(workspaceDir, PI_SKILLS_DIR);
}

/** `null` for a member that is no skill, or whose identity does not parse. */
function memberDir(identity: PackageIdentity, pkg: BundlePackage): string | null {
  if ((pkg.manifest as { type?: unknown }).type !== "skill") return null;
  const parsed = parsePackageIdentity(identity);
  if (!parsed) return null;
  return `${PI_SKILLS_DIR}/${parsed.packageId}`;
}

/** A bundle member as the workspace holds it: its directory and its files, workspace-relative. */
export interface BundleWorkspaceMember {
  dir: string;
  files: Array<{ path: string; bytes: Uint8Array }>;
}

export function bundleWorkspaceMembers(bundle: Bundle): BundleWorkspaceMember[] {
  const members: BundleWorkspaceMember[] = [];
  for (const [identity, pkg] of bundle.packages) {
    if (identity === bundle.root) continue;
    const dir = memberDir(identity, pkg);
    if (!dir) continue;
    const files: BundleWorkspaceMember["files"] = [];
    for (const [relative, bytes] of pkg.files) {
      if (NOT_MATERIALISED.has(relative)) continue;
      if (!relative || relative.endsWith("/")) continue;
      files.push({ path: `${dir}/${relative}`, bytes });
    }
    members.push({ dir, files });
  }
  return members;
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
