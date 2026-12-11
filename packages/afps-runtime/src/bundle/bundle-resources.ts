// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The documents of a {@link Bundle} an agent reads by URI when it runs without
 * a workspace: each skill member's files (`skill://@scope/name/<path>`) and the
 * `INTEGRATION.md` of each integration the root declares
 * (`integration://@scope/name/INTEGRATION.md`). A runner with a workspace
 * materialises the same files under `.pi/` instead (`prepareBundleForPi`).
 *
 * The bundle is the run's frozen package: what is served is exactly what the
 * run was launched with, never a newer published or draft version.
 */

import { decodeSkillMarkdown, parseSkillFrontmatter } from "@appstrate/afps-shared/companion-files";
import type { Bundle, BundlePackage } from "./types.ts";
import { parsePackageIdentity } from "./types.ts";
import { readIntegrationRefs } from "../resolvers/integration-api-call.ts";
import { resolvePackageRef } from "../resolvers/bundle-adapter.ts";

const SKILL_URI_PREFIX = "skill://";
const INTEGRATION_URI_PREFIX = "integration://";
const INTEGRATION_DOC = "INTEGRATION.md";
const SKILL_DOC = "SKILL.md";

/**
 * Files of a skill member that are packaging, not content: the same set the
 * workspace materialiser leaves out.
 */
const NOT_SERVED: ReadonlySet<string> = new Set(["RECORD", "manifest.json"]);

/** A skill as the agent is told about it. */
export interface BundleSkill {
  /** The `name` of its `SKILL.md` frontmatter, else its package id. */
  name: string;
  description: string;
  /** Where its `SKILL.md` is read: its URI, or its path in the workspace. */
  location: string;
}

/** The text of a bundle document. */
interface BundleResourceText {
  text: string;
  mimeType: string;
}

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/** URI of `path` inside the skill member `packageId` (`@scope/name`). */
function bundleSkillFileUri(packageId: string, path: string): string {
  return `${SKILL_URI_PREFIX}${packageId}/${encodePath(path)}`;
}

/** URI of the `INTEGRATION.md` of integration `integrationId` (`@scope/name`). */
export function integrationDocUri(integrationId: string): string {
  return `${INTEGRATION_URI_PREFIX}${integrationId}/${INTEGRATION_DOC}`;
}

function skillMembers(bundle: Bundle): Array<{ packageId: string; pkg: BundlePackage }> {
  const out: Array<{ packageId: string; pkg: BundlePackage }> = [];
  for (const [identity, pkg] of bundle.packages) {
    if (identity === bundle.root) continue;
    if ((pkg.manifest as { type?: unknown }).type !== "skill") continue;
    const parsed = parsePackageIdentity(identity);
    if (parsed) out.push({ packageId: parsed.packageId, pkg });
  }
  return out;
}

/**
 * Every skill member that ships a `SKILL.md`, in bundle order, located by
 * `locate` (by default its URI; a run whose workspace holds the skills
 * locates them by their path there).
 */
export function skillsFromBundle(
  bundle: Bundle,
  locate: (packageId: string, file: string) => string = bundleSkillFileUri,
): BundleSkill[] {
  return skillMembers(bundle).flatMap(({ packageId, pkg }) => {
    const bytes = pkg.files.get(SKILL_DOC);
    if (!bytes) return [];
    const frontmatter = parseSkillFrontmatter(decodeSkillMarkdown(bytes));
    return [
      {
        name: frontmatter.name || packageId,
        description: frontmatter.description,
        location: locate(packageId, SKILL_DOC),
      },
    ];
  });
}

/** Which documents {@link readBundleResource} serves for `bundle`: skill files, integration docs. */
export function bundleResourceKinds(bundle: Bundle): { skills: boolean; integrations: boolean } {
  return {
    skills: skillMembers(bundle).length > 0,
    integrations: readIntegrationRefs(bundle).some(
      (ref) => resolvePackageRef(bundle, ref)?.files.has(INTEGRATION_DOC) === true,
    ),
  };
}

function mimeTypeOf(path: string): string {
  return path.endsWith(".md") ? "text/markdown" : "text/plain";
}

function decode(bytes: Uint8Array, path: string): BundleResourceText {
  return { text: new TextDecoder().decode(bytes), mimeType: mimeTypeOf(path) };
}

/** The bundle document behind `uri`, or `null` when the bundle serves no such URI. */
export function readBundleResource(bundle: Bundle, uri: string): BundleResourceText | null {
  if (uri.startsWith(SKILL_URI_PREFIX)) {
    for (const { packageId, pkg } of skillMembers(bundle)) {
      const prefix = `${SKILL_URI_PREFIX}${packageId}/`;
      if (!uri.startsWith(prefix)) continue;
      let path: string;
      try {
        path = uri.slice(prefix.length).split("/").map(decodeURIComponent).join("/");
      } catch {
        return null;
      }
      if (NOT_SERVED.has(path) || bundleSkillFileUri(packageId, path) !== uri) return null;
      const bytes = pkg.files.get(path);
      return bytes ? decode(bytes, path) : null;
    }
    return null;
  }
  if (uri.startsWith(INTEGRATION_URI_PREFIX)) {
    for (const ref of readIntegrationRefs(bundle)) {
      if (integrationDocUri(ref.name) !== uri) continue;
      const bytes = resolvePackageRef(bundle, ref)?.files.get(INTEGRATION_DOC);
      return bytes ? decode(bytes, INTEGRATION_DOC) : null;
    }
  }
  return null;
}
