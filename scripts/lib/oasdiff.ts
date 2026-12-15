// SPDX-License-Identifier: Apache-2.0
/// <reference types="bun" />

/**
 * Shared helper: compare two OpenAPI documents with oasdiff, the engine of
 * `bun run detect:breaking`. Its default severities are the gate's policy: an `ERR`
 * change fails it, `WARN` and `INFO` are printed.
 *
 * `--flatten-allof` merges `allOf` members before the diff: compared member by member, a
 * listed resource newly composed with `allOf` reads as all its properties removed.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensurePinnedBinary, type PinnedRelease } from "./pinned-release-binary.ts";

/** Pinned release. Bumping the version means re-transcribing every digest. */
const VERSION = "1.43.0";

/** The release ships one universal macOS tarball. Digests: its `checksums.txt`. */
const DARWIN_ALL = "fa712c8034ed9acef1c38c14210369e1e5713ba7d9baadc2a94bf95a99973455";

const OASDIFF: PinnedRelease = {
  name: "oasdiff",
  version: VERSION,
  checksums: {
    darwin_amd64: DARWIN_ALL,
    darwin_arm64: DARWIN_ALL,
    linux_amd64: "bbea2c3c731e5f68fca65d459a239cc8cd55b2e9a0b67322c001c0c2d1ffb4c5",
    linux_arm64: "486ec62e9bbd2c8e4f4223c873f5bac8348440bfb25e8c0b3cb8046e25745817",
  },
  assetUrl: (slug) =>
    `https://github.com/oasdiff/oasdiff/releases/download/v${VERSION}/oasdiff_${VERSION}_${
      slug.startsWith("darwin_") ? "darwin_all" : slug
    }.tar.gz`,
};

interface OasdiffResult {
  /** At least one change is `ERR`. */
  breaking: boolean;
  /** Every change, as oasdiff prints its changelog. */
  report: string;
}

export async function compareWithOasdiff(
  baseline: unknown,
  current: unknown,
): Promise<OasdiffResult> {
  const binary = await ensurePinnedBinary(OASDIFF);
  const dir = mkdtempSync(join(tmpdir(), "appstrate-oasdiff-"));
  try {
    const baselinePath = join(dir, "baseline.json");
    const currentPath = join(dir, "current.json");
    await Bun.write(baselinePath, JSON.stringify(baseline));
    await Bun.write(currentPath, JSON.stringify(current));

    const run = Bun.spawnSync(
      [binary, "changelog", baselinePath, currentPath, "--flatten-allof", "--fail-on", "ERR"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const report = `${run.stdout.toString()}${run.stderr.toString()}`.trim();
    if (run.exitCode !== 0 && run.exitCode !== 1) {
      throw new Error(`oasdiff exited with ${run.exitCode}:\n${report}`);
    }
    return { breaking: run.exitCode === 1, report };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** How deep {@link baselineDrift} names a difference: one path, one component, else the member. */
const DRIFT_DEPTH: Record<string, number> = { paths: 1, components: 2 };

/** Where the committed baseline and the generated spec differ, by JSON pointer. */
export function baselineDrift(
  committed: Record<string, unknown>,
  generated: Record<string, unknown>,
): string[] {
  const walk = (a: unknown, b: unknown, at: string, depth: number): string[] => {
    if (Bun.deepEquals(a, b, true)) return [];
    if (depth === 0) return [at];
    const left = (a ?? {}) as Record<string, unknown>;
    const right = (b ?? {}) as Record<string, unknown>;
    return [...new Set([...Object.keys(left), ...Object.keys(right)])].flatMap((key) =>
      walk(
        left[key],
        right[key],
        `${at}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`,
        at === "" ? (DRIFT_DEPTH[key] ?? 0) : depth - 1,
      ),
    );
  };
  return walk(committed, generated, "", 1);
}
