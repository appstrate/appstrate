// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The documents of a {@link Bundle} an agent reads by URI: each skill member's
 * files (`skill://@scope/name/<path>`) and the `INTEGRATION.md` of each
 * integration the root declares (`integration://@scope/name/INTEGRATION.md`).
 * A run with a workspace also gets the skills under `.pi/skills/`, where their
 * scripts run (`prepareBundleForPi`, `placeRunFiles`).
 *
 * The bundle is the run's frozen package: what is served is exactly what the
 * run was launched with, never a newer published or draft version.
 */

import semver from "semver";
import { decodeSkillMarkdown, parseSkillFrontmatter } from "@appstrate/afps-shared/companion-files";
import { parseManifestSkills, type ManifestSkillEntry } from "@appstrate/core/dependencies";
import { isModelInvocable } from "@appstrate/core/skill-uri";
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
  packageId: string;
  version: string;
  /** The `name` of its `SKILL.md` frontmatter, else its package id. */
  name: string;
  description: string;
  /** Its whole `SKILL.md`, frontmatter included. */
  content: string;
}

/** The skills of a bundle, by how a run gives them to its agent. */
export interface BundleSkills {
  /** Whole in the system prompt: declared by the root and not `on_demand`, in declaration order. */
  loaded: BundleSkill[];
  /** By name and description: `on_demand`, or a dependency of another skill, in bundle order. */
  announced: BundleSkill[];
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
export function bundleSkillFileUri(packageId: string, path: string): string {
  return `${SKILL_URI_PREFIX}${packageId}/${encodePath(path)}`;
}

/** URI of the `INTEGRATION.md` of integration `integrationId` (`@scope/name`). */
export function integrationDocUri(integrationId: string): string {
  return `${INTEGRATION_URI_PREFIX}${integrationId}/${INTEGRATION_DOC}`;
}

interface BundleSkillMember {
  packageId: string;
  version: string;
  pkg: BundlePackage;
}

/**
 * The skill members of a bundle, one per package id. Its tree may hold several versions of a skill:
 * the agent gets the highest the root's range takes, or the highest when the root declares none.
 */
export function bundleSkillMembers(bundle: Bundle): BundleSkillMember[] {
  const ranges = new Map(declaredSkills(bundle).map(({ id, version }) => [id, version]));
  const byId = new Map<string, Map<string, BundlePackage>>();
  for (const [identity, pkg] of bundle.packages) {
    if (identity === bundle.root) continue;
    if ((pkg.manifest as { type?: unknown }).type !== "skill") continue;
    const parsed = parsePackageIdentity(identity);
    if (!parsed) continue;
    const versions = byId.get(parsed.packageId) ?? new Map<string, BundlePackage>();
    byId.set(parsed.packageId, versions.set(parsed.version, pkg));
  }
  return [...byId].map(([packageId, versions]) => {
    const highestFirst = [...versions.keys()].sort(semver.rcompare);
    const range = ranges.get(packageId);
    // An override may have replaced the declared version by one its range does not take.
    const version =
      (range === undefined ? null : semver.maxSatisfying(highestFirst, range)) ?? highestFirst[0]!;
    return { packageId, version, pkg: versions.get(version)! };
  });
}

function declaredSkills(bundle: Bundle): ManifestSkillEntry[] {
  return parseManifestSkills(
    (bundle.packages.get(bundle.root)?.manifest ?? {}) as Record<string, unknown>,
  );
}

/**
 * Every skill member that ships a `SKILL.md`, sorted by {@link BundleSkills}. One reached only
 * through another skill is left out when its frontmatter says `disable-model-invocation: true`;
 * the root's own declaration outranks that flag.
 */
export function skillsFromBundle(bundle: Bundle): BundleSkills {
  const declared = declaredSkills(bundle);
  const onDemand = new Map(declared.map((entry) => [entry.id, entry.on_demand === true]));
  const loaded = new Map<string, BundleSkill>();
  const announced: BundleSkill[] = [];
  for (const { packageId, version, pkg } of bundleSkillMembers(bundle)) {
    const bytes = pkg.files.get(SKILL_DOC);
    if (!bytes) continue;
    const content = decodeSkillMarkdown(bytes);
    const { name, description, fields } = parseSkillFrontmatter(content);
    const skill = { packageId, version, name: name || packageId, description, content };
    if (onDemand.get(packageId) === false) {
      loaded.set(packageId, skill);
    } else if (onDemand.has(packageId) || isModelInvocable(fields)) {
      announced.push(skill);
    }
  }
  return { loaded: declared.flatMap(({ id }) => loaded.get(id) ?? []), announced };
}

/** Which documents {@link readBundleResource} serves for `bundle`: skill files, integration docs. */
export function bundleResourceKinds(bundle: Bundle): { skills: boolean; integrations: boolean } {
  return {
    skills: bundleSkillMembers(bundle).length > 0,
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
    for (const { packageId, pkg } of bundleSkillMembers(bundle)) {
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
