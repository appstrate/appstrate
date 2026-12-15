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

/**
 * Where the committed baseline and the generated spec differ: each differing path, component and
 * other top-level member, by JSON pointer. Empty when they are equal.
 */
export function baselineDrift(
  committed: Record<string, unknown>,
  generated: Record<string, unknown>,
): string[] {
  const pointers: string[] = [];
  const escape = (key: string) => key.replaceAll("~", "~0").replaceAll("/", "~1");
  const compareMembers = (prefix: string, a: unknown, b: unknown) => {
    const left = (a ?? {}) as Record<string, unknown>;
    const right = (b ?? {}) as Record<string, unknown>;
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
      if (!Bun.deepEquals(left[key], right[key], true)) pointers.push(`${prefix}/${escape(key)}`);
    }
  };
  for (const key of new Set([...Object.keys(committed), ...Object.keys(generated)])) {
    if (Bun.deepEquals(committed[key], generated[key], true)) continue;
    if (key === "paths") {
      compareMembers("/paths", committed.paths, generated.paths);
    } else if (key === "components") {
      const left = (committed.components ?? {}) as Record<string, unknown>;
      const right = (generated.components ?? {}) as Record<string, unknown>;
      for (const section of new Set([...Object.keys(left), ...Object.keys(right)])) {
        compareMembers(`/components/${escape(section)}`, left[section], right[section]);
      }
    } else {
      pointers.push(`/${escape(key)}`);
    }
  }
  return pointers;
}
