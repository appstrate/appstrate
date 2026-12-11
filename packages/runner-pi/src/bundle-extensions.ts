// SPDX-License-Identifier: Apache-2.0

/**
 * prepareBundleForPi — takes a {@link Bundle} and materialises its skill and
 * integration members on disk (`.pi/skills/`, `.pi/integrations/`), where the
 * prompt tells the agent to read them.
 *
 * What lands there is each member's content files: `SKILL.md` /
 * `INTEGRATION.md` and the companion files they reference. Not written:
 *   - a member's manifest (`manifest.json`, or an integration's
 *     `integration.json`): the agent only reads `INTEGRATION.md` / `SKILL.md`,
 *     and an integration manifest carries connection data (remote URL, header
 *     values, auth configuration) the run must not hand the agent. The runtime
 *     reads manifests from the in-memory {@link Bundle}, never from the
 *     workspace;
 *   - an integration's `server/` subtree: server code runs in the sidecar's
 *     runner, which fetches it from the platform, never from the workspace;
 *   - `RECORD`, a packaging artefact.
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
import {
  PI_INTEGRATIONS_DIR,
  PI_SKILLS_DIR,
  parsePackageIdentity,
} from "@appstrate/afps-runtime/bundle";

export interface PrepareBundleOptions {
  /**
   * Agent workspace directory. The helper writes:
   *   - `{workspaceDir}/.pi/skills/<packageId>/**`        (skill members)
   *   - `{workspaceDir}/.pi/integrations/<packageId>/**`  (integration members)
   *
   * Every file of a member except `RECORD`, `manifest.json`,
   * `integration.json` and, for an integration, its `server/` subtree.
   */
  workspaceDir: string;
}

/** Where a workspace's skills live: `{workspaceDir}/.pi/skills/<packageId>/`. */
export function piSkillsDir(workspaceDir: string): string {
  return path.join(workspaceDir, PI_SKILLS_DIR);
}

/** Member types written to the workspace, keyed to their workspace-relative dir. */
const MATERIALISED_DIRS: ReadonlyMap<unknown, string> = new Map([
  ["skill", PI_SKILLS_DIR],
  ["integration", PI_INTEGRATIONS_DIR],
]);

/**
 * Workspace-relative directory a bundle member is materialised into, or
 * `null` when its type is not written to the workspace (agents, unknown
 * types) or its identity does not parse.
 */
function memberDir(identity: PackageIdentity, pkg: BundlePackage): string | null {
  const dir = MATERIALISED_DIRS.get((pkg.manifest as { type?: unknown }).type);
  if (!dir) return null;
  const parsed = parsePackageIdentity(identity);
  if (!parsed) return null;
  return `${dir}/${parsed.packageId}`;
}

/** A bundle member as the workspace holds it: its directory and its files, workspace-relative. */
export interface BundleWorkspaceMember {
  dir: string;
  files: Array<{ path: string; bytes: Uint8Array }>;
}

/**
 * The skill and integration members of `bundle` as the workspace holds them:
 * every file except {@link NOT_MATERIALISED} and, for an integration, its
 * `server/` subtree, under `.pi/skills/<packageId>/` or
 * `.pi/integrations/<packageId>/`. One answer for every way a workspace is
 * written: {@link prepareBundleForPi} on this machine, `placeRunFiles` through
 * a port.
 */
export function bundleWorkspaceMembers(bundle: Bundle): BundleWorkspaceMember[] {
  const members: BundleWorkspaceMember[] = [];
  for (const [identity, pkg] of bundle.packages) {
    if (identity === bundle.root) continue;
    const dir = memberDir(identity, pkg);
    if (!dir) continue;
    const isIntegration = (pkg.manifest as { type?: unknown }).type === "integration";
    const files: BundleWorkspaceMember["files"] = [];
    for (const [relative, bytes] of pkg.files) {
      if (NOT_MATERIALISED.has(relative)) continue;
      if (isIntegration && relative.startsWith(INTEGRATION_SERVER_DIR)) continue;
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

/**
 * Files of a member that are never written to the workspace: `RECORD` is a
 * packaging artefact, and the manifest (`manifest.json`, or the
 * `integration.json` an integration may carry instead) holds connection data
 * the agent must not hold (it reads `SKILL.md` / `INTEGRATION.md` instead).
 */
const NOT_MATERIALISED: ReadonlySet<string> = new Set([
  "RECORD",
  "manifest.json",
  "integration.json",
]);

/** A local integration's server payload: run by the sidecar's runner, never read by the agent. */
const INTEGRATION_SERVER_DIR = "server/";
