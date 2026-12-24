// SPDX-License-Identifier: Apache-2.0
/// <reference types="bun" />

/**
 * The repo's lint entrypoint — `bun run lint` (and `lint:fix`).
 *
 * It scopes oxlint to TRACKED content instead of the working tree (the reasons
 * are in `scripts/lib/tracked-files.ts`), and refuses to report success over a
 * file oxlint was handed and did not read.
 *
 * Any extra argument is forwarded to oxlint verbatim, which is what makes
 * `lint:fix` (`--fix`) the same scope as `lint`.
 *
 * `//#lint`'s turbo `inputs` mirror this scope — see the note there.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyMissingFilePolicy,
  missingFromWorktree,
  SOURCE_GLOBS,
  trackedIndexFiles,
} from "./lib/tracked-files.ts";

const REPO_ROOT = join(import.meta.dir, "..");

/**
 * The tracked files `ignorePatterns` (`oxlint.config.ts`) removes from the
 * lint. oxlint drops an ignored path without a word, even one named on its
 * command line, so an over-broad pattern would leave `bun run lint` green over
 * code no rule ever saw: the set is asserted instead.
 *
 * Liveness is checked against the git INDEX, not the working tree: the one entry
 * is a generated file, and `rm` + regenerate must not fail the gate in between.
 */
export const KNOWN_IGNORED: readonly string[] = [
  "apps/web/src/api/schema.d.ts",
  // node-postgres, bundled by scripts/vendor-pg.ts
  "scripts/system-packages/integration-sql-1.0.0/server/vendor/pg.js",
];

/** The ignored set is exactly `KNOWN_IGNORED` — no more, no fewer. */
export function assertIgnoredSetIsExact(ignored: readonly string[]): void {
  const unexpected = ignored.filter((file) => !KNOWN_IGNORED.includes(file));
  const dead = KNOWN_IGNORED.filter((file) => !ignored.includes(file));
  if (unexpected.length === 0 && dead.length === 0) return;

  const parts: string[] = [];
  if (unexpected.length > 0) {
    parts.push(
      `${unexpected.length} tracked file(s) were handed to oxlint and not read, and are not ` +
        `listed in KNOWN_IGNORED (scripts/lint.ts):\n` +
        unexpected
          .slice(0, 20)
          .map((f) => `  - ${f}`)
          .join("\n") +
        (unexpected.length > 20 ? `\n  … and ${unexpected.length - 20} more` : "") +
        `\nEither narrow \`ignorePatterns\` in oxlint.config.ts, or add the paths here with the` +
        `\nreason they are generated/vendored.`,
    );
  }
  if (dead.length > 0) {
    parts.push(
      `${dead.length} KNOWN_IGNORED entr(y|ies) in scripts/lint.ts no longer match an ignored ` +
        `tracked file:\n` +
        dead.map((f) => `  - ${f}`).join("\n") +
        `\nThe path moved, it left the git index, or it stopped being ignored. Delete the entry,` +
        `\nor repoint it: it would silently excuse whatever appears at that path tomorrow.`,
    );
  }
  throw new Error(`lint: oxlint's ignored set has drifted.\n\n${parts.join("\n\n")}`);
}

/** Bun, not the package's node shebang: it loads the `.ts` config and plugin as they are. */
const OXLINT = [process.execPath, join(REPO_ROOT, "node_modules/oxlint/bin/oxlint")];

/**
 * The files of `handed` oxlint would lint, under the config and flags of the run.
 *
 * Through a file, never a pipe: under Bun oxlint cannot make its stdout
 * blocking, and drops what does not fit in the pipe's buffer.
 */
function readByOxlint(handed: readonly string[], flags: readonly string[]): Set<string> {
  const dir = mkdtempSync(join(tmpdir(), "appstrate-lint-"));
  try {
    const listing = join(dir, "files");
    const proc = Bun.spawnSync({
      cmd: [...OXLINT, "--debug=files", ...flags, ...handed],
      cwd: REPO_ROOT,
      stdout: Bun.file(listing),
      stderr: "inherit",
    });
    if (!proc.success) throw new Error(`lint: \`oxlint --debug=files\` exited ${proc.exitCode}.`);
    return new Set(readFileSync(listing, "utf8").split("\n").filter(Boolean));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function main(flags: readonly string[]): number {
  const indexed = trackedIndexFiles(SOURCE_GLOBS, "lintable file");
  // A tracked file missing from the working tree is a `git rm` not yet committed
  // or a refactor in flight, not a lint finding.
  const missing = missingFromWorktree(indexed);
  const present = applyMissingFilePolicy(indexed, missing, "lintable file", "skip");

  const read = readByOxlint(present, flags);
  assertIgnoredSetIsExact([
    ...present.filter((file) => !read.has(file)),
    ...missing.filter((file) => KNOWN_IGNORED.includes(file)),
  ]);

  const proc = Bun.spawnSync({
    cmd: [...OXLINT, ...flags, ...present],
    cwd: REPO_ROOT,
    stdio: ["inherit", "inherit", "inherit"],
  });
  return proc.exitCode ?? 1;
}

if (import.meta.main) {
  process.exit(main(Bun.argv.slice(2)));
}
