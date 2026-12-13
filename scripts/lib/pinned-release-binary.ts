// SPDX-License-Identifier: Apache-2.0
/// <reference types="bun" />

/**
 * Shared helper: a Go tool a gate runs, fetched from its author's GitHub release at a
 * pinned version. The tarball's SHA-256 must match the digest transcribed from that
 * release's checksums file before anything is extracted; the binary is then cached under
 * `node_modules/.cache/<name>/<version>`.
 */

import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

export interface PinnedRelease {
  /** The binary's name, also its path inside the tarball. */
  name: string;
  version: string;
  /** SHA-256 of each release tarball, keyed by `<os>_<arch>` (`darwin|linux` × `amd64|arm64`). */
  checksums: Readonly<Record<string, string>>;
  /** The URL of the tarball serving a slug. */
  assetUrl(slug: string): string;
}

const ROOT = join(import.meta.dir, "../..");

/** Map Bun's platform/arch onto an `<os>_<arch>` slug. */
function platformSlug(name: string, platform: string, arch: string): string {
  const os = platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : undefined;
  const cpu = arch === "arm64" ? "arm64" : arch === "x64" ? "amd64" : undefined;
  if (!os || !cpu) {
    throw new Error(
      `${name} publishes no release for ${platform}/${arch}. Supported here: darwin|linux × arm64|x64.`,
    );
  }
  return `${os}_${cpu}`;
}

async function download(release: PinnedRelease, slug: string, dir: string): Promise<void> {
  const { name, version } = release;
  const url = release.assetUrl(slug);
  const expected = release.checksums[slug];
  if (!expected)
    throw new Error(`No pinned ${name} checksum for ${slug} — add one before using it.`);

  process.stdout.write(`[${name}] fetching ${name} ${version} (${slug})…\n`);
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) {
    throw new Error(
      `Could not download ${name} ${version} (${slug}): HTTP ${res.status} from ${url}. ` +
        `This gate needs network access on its first run; the binary is cached afterwards.`,
    );
  }
  const bytes = new Uint8Array(await res.arrayBuffer());

  const actual = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  if (actual !== expected) {
    throw new Error(
      `Checksum mismatch for ${name} ${version} (${slug}).\n` +
        `  expected ${expected}\n  actual   ${actual}\n` +
        `Refusing to run it. Either the release was re-cut, or the download was tampered with.`,
    );
  }

  // A fresh directory, so a half-extracted earlier attempt never passes for a cache.
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const tarball = join(dir, `${name}.tar.gz`);
  await Bun.write(tarball, bytes);

  const tar = Bun.spawnSync(["tar", "xzf", tarball, "-C", dir, name], { stderr: "pipe" });
  if (tar.exitCode !== 0) {
    throw new Error(`Extracting ${name} failed: ${tar.stderr.toString().trim()}`);
  }
  rmSync(tarball, { force: true });
  chmodSync(join(dir, name), 0o755);
}

/** @returns the path of the verified binary, downloading it on first use. */
export async function ensurePinnedBinary(release: PinnedRelease): Promise<string> {
  const dir = join(ROOT, "node_modules/.cache", release.name, release.version);
  const binary = join(dir, release.name);
  if (!existsSync(binary)) {
    await download(release, platformSlug(release.name, process.platform, process.arch), dir);
  }
  return binary;
}
