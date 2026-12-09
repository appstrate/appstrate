// SPDX-License-Identifier: Apache-2.0

/**
 * Read the OpenAPI baseline as it stood at a git ref (a release tag, a commit), without touching the
 * working tree. Lets `detect-breaking-changes.ts --against <ref>` list what changed since a release.
 */

/** Path of the baseline inside the repository. */
export const BASELINE_REPO_PATH = "apps/api/src/openapi/baseline.json";

/** The ref named by `--against <ref>` or `--against=<ref>`; `null` when the flag is absent. Throws when it has no value. */
export function parseAgainstArg(argv: readonly string[]): string | null {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    let value: string | undefined;
    if (arg === "--against") value = argv[i + 1];
    else if (arg.startsWith("--against=")) value = arg.slice("--against=".length);
    else continue;
    if (value === undefined || value === "" || value.startsWith("--")) {
      throw new Error("--against needs a git ref (for example `--against v1.0.0-beta.74`)");
    }
    return value;
  }
  return null;
}

/** The baseline JSON text at `ref`. Throws a readable error when the ref or the file does not exist. */
export function readBaselineAtRef(ref: string, cwd: string): string {
  const verify = Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    cwd,
  });
  if (verify.exitCode !== 0) {
    throw new Error(`git ref '${ref}' does not exist (fetch the tags: git fetch --tags)`);
  }
  const show = Bun.spawnSync(["git", "show", `${ref}:${BASELINE_REPO_PATH}`], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (show.exitCode !== 0) {
    throw new Error(`'${ref}' holds no ${BASELINE_REPO_PATH}: ${show.stderr.toString().trim()}`);
  }
  return show.stdout.toString();
}
