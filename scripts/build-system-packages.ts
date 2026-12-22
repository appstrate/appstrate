// SPDX-License-Identifier: Apache-2.0

/**
 * Build or validate AFPS archives for all system packages.
 *
 * Sources:  scripts/system-packages/{type}-{name}-{version}/
 * Output:   system-packages/{type}-{name}-{version}.afps
 *
 * Discovers every package source directory regardless of type (`integration-*`
 * AFPS integration manifests, plus skills if any). A local integration carries
 * its MCP server payload (`server/**`) next to its manifest, and every file of the
 * source directory is bundled, so the archive is self-contained. `validateManifest`
 * dispatches by root `type`, so the loop below is type-agnostic.
 *
 * Each source directory must contain a manifest.json. All files in the
 * directory are bundled into the archive.
 *
 * By convention, one version per package lives in sources (the build and the
 * loader accept several; nothing enforces it). A released version is
 * immutable, so changing a package means renaming its directory to the next
 * version and setting `version` to match; the build then deletes the previous
 * archive as an orphan.
 *
 * These sources are the reference manifests authors copy, so every one must
 * declare the `schema_version` the platform writes (`AFPS_SCHEMA_VERSION`).
 * Reading stays lenient on purpose — any 0.x loads — so this build is the
 * only place that notices a spec bump leaving them behind.
 *
 * No source may inject a credential over HTTP (`delivery.http` or the auth-type
 * default) without an allowlist that names its hosts (`findUnboundedInjectedCredentials`),
 * hold an expression the platform does not evaluate (`findUnevaluableExpressions`), declare
 * a scope that is not one OAuth scope token (`findInvalidScopeTokens`), nor default to a tool
 * it hides or one outside the catalog its manifest declares (`findUnexposedDefaultTools`): four of the
 * `@appstrate/core/integration` rules every manifest write path applies.
 *
 * A package imports only its own files, so a helper two packages need is
 * copied into each. The reference lives in `scripts/system-packages-shared/`
 * at the path its copies take inside a package (`server/proxy-connect.ts`),
 * every copy must be byte-identical to it, a file named like it elsewhere in a
 * package is refused, and so is a reference no package holds
 * (`findSharedCopyViolations`). Every file in that directory is a reference,
 * so nothing else goes there; what a package does with its copy is written in
 * that package's own `index.ts`.
 *
 * Usage:
 *   bun run scripts/build-system-packages.ts           # build archives
 *   bun run scripts/build-system-packages.ts --check   # validate only (no write)
 */
import { readdir, readFile, lstat, stat, writeFile, unlink } from "node:fs/promises";
import { basename, join, posix, relative, sep } from "node:path";
import { AFPS_SCHEMA_VERSION, validateManifest } from "@appstrate/core/validation";
import { zipArtifact } from "@appstrate/core/zip";
import { computeIntegrity } from "@appstrate/core/integrity";
import {
  findInvalidLocalToolSchemas,
  findInvalidScopeTokens,
  findPartlyDeclaredToolSchemas,
  findUnboundedInjectedCredentials,
  findUnevaluableExpressions,
  findUnexposedDefaultTools,
} from "@appstrate/core/integration";

/** A source tree's files: POSIX relative path → bytes. */
type Files = Record<string, Uint8Array>;

/**
 * Recursively collect every regular file under `root` into the zip
 * entry map, keyed by POSIX-style relative path. Entries are probed with
 * `lstat` (NOT `stat`) so symlinks are detected rather than followed:
 * a symlink could otherwise dereference a sensitive file (e.g. an
 * absolute link to /etc/shadow or an escape via `../`) and embed its
 * contents into the published AFPS archive. We refuse symlinks outright
 * — system packages are plain file trees and never legitimately need
 * one. Subdirectories named `node_modules` are skipped — they should
 * never be bundled into a system package.
 */
export async function collectZipEntries(root: string): Promise<Files> {
  const entries: Files = {};
  async function walk(dir: string): Promise<void> {
    const names = await readdir(dir);
    for (const name of names) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      const full = join(dir, name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        throw new Error(
          `Refusing to bundle symlink into a system package: ${basename(root)}/${relative(root, full)} — ` +
            `symlinks can smuggle files from outside the source tree into the archive. ` +
            `Replace it with a real file.`,
        );
      }
      if (st.isDirectory()) {
        await walk(full);
      } else if (st.isFile()) {
        const rel = relative(root, full).split(sep).join(posix.sep);
        entries[rel] = new Uint8Array(await readFile(full));
      }
    }
  }
  await walk(root);
  return entries;
}

type SharedCopyViolation =
  | { kind: "divergent"; dirName: string; path: string }
  | { kind: "misplaced"; dirName: string; path: string; reference: string }
  | { kind: "orphan"; path: string };

/**
 * Every package file that breaks the shared-copy rule. Pure: takes the entries
 * `collectZipEntries` already read, so what is compared is what gets bundled.
 *
 * A file of the shared directory at relative path P is a reference; a package
 * file at the same P is a copy of it, and must be byte-identical. A reference
 * no package holds at its P is refused too: it would guard nothing. So is a
 * package file named like a reference (case ignored) at another path: a copy
 * the comparison would otherwise never see.
 */
export function findSharedCopyViolations(
  references: Files,
  packages: Iterable<readonly [dirName: string, files: Files]>,
): SharedCopyViolation[] {
  const violations: SharedCopyViolation[] = [];
  const held = new Set<string>();
  const referencePaths = Object.keys(references);
  for (const [dirName, files] of packages) {
    for (const path of Object.keys(files)) {
      if (path in references) continue;
      const name = foldedBaseName(path);
      const reference = referencePaths.find((r) => foldedBaseName(r) === name);
      if (reference !== undefined) {
        violations.push({ kind: "misplaced", dirName, path, reference });
      }
    }
    for (const [path, reference] of Object.entries(references)) {
      const copy = files[path];
      if (!copy) continue;
      held.add(path);
      if (Buffer.compare(copy, reference) !== 0) {
        violations.push({ kind: "divergent", dirName, path });
      }
    }
  }
  for (const path of referencePaths) {
    if (!held.has(path)) violations.push({ kind: "orphan", path });
  }
  return violations;
}

/** A file's base name, case folded: how a copy at the wrong path is recognised. */
function foldedBaseName(path: string): string {
  return posix.basename(path).toLowerCase();
}

/** One line of the build's refusal for `v`. */
function describeSharedCopyViolation(v: SharedCopyViolation): string {
  switch (v.kind) {
    case "divergent":
      return `${v.dirName}/${v.path}: differs from the reference`;
    case "misplaced":
      return `${v.dirName}/${v.path}: a copy of ${v.reference} must sit at that exact path`;
    case "orphan":
      return `${v.path}: no package holds a copy at this path`;
  }
}

/**
 * Every source manifest whose `schema_version` is not `AFPS_SCHEMA_VERSION`,
 * with what it declares (`undefined` when absent). Pure — takes parsed JSON,
 * so it runs before `validateManifest` and on whatever shape the file holds.
 */
export function findSchemaVersionDrift(
  manifests: Iterable<readonly [dirName: string, manifest: unknown]>,
) {
  const drift: { dirName: string; declared: unknown }[] = [];
  for (const [dirName, manifest] of manifests) {
    const declared = (manifest as { schema_version?: unknown } | null)?.schema_version;
    if (declared !== AFPS_SCHEMA_VERSION) drift.push({ dirName, declared });
  }
  return drift;
}

const checkOnly = process.argv.includes("--check");
const SOURCES_DIR = join(import.meta.dir, "system-packages");
const OUTPUT_DIR = join(import.meta.dir, "../system-packages");
// Outside SOURCES_DIR on purpose: every directory there is taken for a package.
const SHARED_DIR = join(import.meta.dir, "system-packages-shared");

async function main() {
  const entries = await readdir(SOURCES_DIR);
  const dirs = entries.filter((e) => !e.startsWith(".") && e !== "node_modules").sort();
  const existingAfps = await readdir(OUTPUT_DIR);
  let count = 0;
  const byType: Record<string, number> = {};

  // Compute the set of archive names that should exist, based on source
  // dirs. Used below to detect orphan `.afps` files (source removed but
  // archive left behind — they would otherwise be loaded at boot and
  // resurface in the UI as "Intégré" packages). Manifests are parsed and
  // files read here, once, so every guard below runs before anything is
  // written, and the archive bundles the very bytes the guards checked.
  const expectedZips = new Set<string>();
  const manifests = new Map<string, unknown>();
  const sources = new Map<string, Files>();
  for (const dirName of dirs) {
    const dirPath = join(SOURCES_DIR, dirName);
    if (!(await stat(dirPath)).isDirectory()) continue;
    expectedZips.add(`${dirName}.afps`);
    manifests.set(dirName, JSON.parse(await readFile(join(dirPath, "manifest.json"), "utf-8")));
    sources.set(dirName, await collectZipEntries(dirPath));
  }

  // Both modes, before the orphan sweep: a failing build leaves system-packages/
  // untouched. Every offender is listed so a spec bump names all of them at once.
  const drift = findSchemaVersionDrift(manifests);
  if (drift.length > 0) {
    console.error(
      `\nSCHEMA VERSION: ${drift.length} source manifest(s) in scripts/system-packages/ do not declare schema_version "${AFPS_SCHEMA_VERSION}" (AFPS_SCHEMA_VERSION):`,
    );
    for (const { dirName, declared } of drift) {
      const found = declared === undefined ? "no schema_version" : JSON.stringify(declared);
      console.error(`  - ${dirName}: ${found}, expected "${AFPS_SCHEMA_VERSION}"`);
    }
    console.error(
      `\nSet schema_version to "${AFPS_SCHEMA_VERSION}" in each and, if that version is already\n` +
        `released, bump its patch version (the \`version\` field AND the directory name),\n` +
        `then run \`bun run build:system-packages\`. Released versions are immutable: changed\n` +
        `content under the same version is refused at boot\n` +
        `(apps/api/src/services/system-packages-sync.ts).\n`,
    );
    process.exit(1);
  }

  const shared = findSharedCopyViolations(await collectZipEntries(SHARED_DIR), sources);
  if (shared.length > 0) {
    console.error(
      `\nSHARED COPY: ${shared.length} violation(s) of the references in scripts/system-packages-shared/:`,
    );
    for (const v of shared) console.error(`  - ${describeSharedCopyViolation(v)}`);
    console.error(
      `\nA package cannot import outside its own directory, so a shared file is copied\n` +
        `into each package that uses it, unchanged and at the reference's own path. Copy\n` +
        `the reference over each copy (or move it to that path), or delete a reference no\n` +
        `package uses. A package whose version is already released then moves to its next\n` +
        `patch version: rename its directory and set \`version\` to match (one version per\n` +
        `package lives here; released versions are immutable).\n`,
    );
    process.exit(1);
  }

  const refused = [...manifests].flatMap(([dirName, manifest]) =>
    [
      findUnboundedInjectedCredentials,
      findUnevaluableExpressions,
      findInvalidScopeTokens,
      findUnexposedDefaultTools,
      findInvalidLocalToolSchemas,
      findPartlyDeclaredToolSchemas,
    ].flatMap((find) => find(manifest).map((v) => ({ dirName, ...v }))),
  );
  if (refused.length > 0) {
    console.error(`\nMANIFEST POLICY: ${refused.length} write-path violation(s):`);
    for (const { dirName, path, message } of refused) {
      console.error(`  - ${dirName}: ${path.join(".")}: ${message}`);
    }
    process.exit(1);
  }

  const orphans = existingAfps.filter((name) => name.endsWith(".afps") && !expectedZips.has(name));
  if (orphans.length > 0) {
    if (checkOnly) {
      console.error(
        `\nORPHAN: ${orphans.length} archive(s) in system-packages/ have no source dir in scripts/system-packages/:`,
      );
      for (const o of orphans) console.error(`  - ${o}`);
      console.error(
        `\nDelete these archives or restore their sources. Orphan archives are\n` +
          `loaded at boot and resurface in the UI as built-in packages.\n`,
      );
      process.exit(1);
    }
    for (const o of orphans) {
      await unlink(join(OUTPUT_DIR, o));
      console.log(`  Deleted orphan: ${o}`);
    }
  }

  for (const [dirName, parsed] of manifests) {
    const result = validateManifest(parsed);
    if (!result.valid) {
      console.error(`INVALID: ${dirName}/manifest.json — ${result.errors.join(", ")}`);
      process.exit(1);
    }

    const manifest = result.manifest;
    const type = (manifest.type as string | undefined) ?? "unknown";
    byType[type] = (byType[type] ?? 0) + 1;

    // Bundle every file in the source dir (recursively), as read above.
    // Subdirectory paths like `server/index.ts` keep their structure inside
    // the archive so a manifest `entry_point: "server/index.ts"` resolves
    // against the extracted bundle root at runtime.
    const zipBytes: Uint8Array = zipArtifact(sources.get(dirName)!);

    if (checkOnly) {
      // Drift guard: the committed archive must be byte-identical to a fresh
      // build of its source. `zipArtifact` is deterministic (fixed mtime), so
      // any difference means someone edited the source dir without rebuilding
      // — the platform would load the stale archive at boot.
      const zipName = `${dirName}.afps`;
      if (!existingAfps.includes(zipName)) {
        console.error(
          `MISSING ARCHIVE: ${zipName} — run \`bun run build:system-packages\` and commit it.`,
        );
        process.exit(1);
      }
      const onDisk = new Uint8Array(await readFile(join(OUTPUT_DIR, zipName)));
      if (onDisk.byteLength !== zipBytes.byteLength || Buffer.compare(onDisk, zipBytes) !== 0) {
        console.error(
          `STALE ARCHIVE: ${zipName} differs from its source dir — run \`bun run build:system-packages\` and commit the rebuilt archive.`,
        );
        process.exit(1);
      }
      console.log(`  ${dirName} [${type}] ✓`);
      count++;
      continue;
    }

    // Delete the existing archive for this exact version, if any. Archives of
    // other versions still in sources are left alone; one whose source dir was
    // renamed to this one went with the orphan sweep above.
    const zipName = `${dirName}.afps`;
    if (existingAfps.includes(zipName)) {
      await unlink(join(OUTPUT_DIR, zipName));
      console.log(`  Deleted old: ${zipName}`);
    }

    // Build archive
    const integrity = computeIntegrity(zipBytes);

    await writeFile(join(OUTPUT_DIR, zipName), zipBytes);
    console.log(`  ${zipName} (${zipBytes.byteLength} bytes) ${integrity}`);
    count++;
  }

  const breakdown = Object.entries(byType)
    .sort()
    .map(([t, n]) => `${n} ${t}`)
    .join(", ");
  console.log(
    `\n${count} system packages ${checkOnly ? "validated" : "built"}${breakdown ? ` (${breakdown})` : ""}`,
  );
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
