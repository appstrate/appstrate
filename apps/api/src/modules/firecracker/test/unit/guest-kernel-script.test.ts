// SPDX-License-Identifier: Apache-2.0

/**
 * `scripts/guest-kernel.sh` decides which kernel a release signs and ships, and its
 * refusals never run in a normal release. Exercised here on copies of the script,
 * with `curl`, `uname` and `build-kernel.sh` replaced.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = readFileSync(join(import.meta.dir, "../../scripts/guest-kernel.sh"), "utf8");
const RECIPE = `mkdir -p "$(dirname "$1")" && echo built > "$1"\n`;
const PUBLISHED = "published\n";
const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "guest-kernel-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Setup {
  arch?: string;
  /** What the release serves; null when the download fails. */
  served?: string | null;
  recipe?: string;
  env?: Record<string, string>;
}

function provide({ arch = "x86_64", served = PUBLISHED, recipe = RECIPE, env = {} }: Setup) {
  const pinned = SCRIPT.replace(
    /RECIPE_SHA256="\w+"/,
    `RECIPE_SHA256="${sha256(RECIPE)}"`,
  ).replaceAll(/VMLINUX_SHA256="\w+"/g, `VMLINUX_SHA256="${sha256(PUBLISHED)}"`);
  writeFileSync(join(dir, "guest-kernel.sh"), pinned);
  writeFileSync(join(dir, "build-kernel.sh"), recipe);
  writeFileSync(join(dir, "served"), served ?? "");
  const stub = (name: string, body: string) => {
    writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  stub("uname", `echo ${arch}`);
  // Called as `curl … -o <file> <url>`.
  stub("curl", served === null ? "exit 22" : `cp "${dir}/served" "\${@: -2:1}"`);

  const out = join(dir, "out/vmlinux");
  const run = Bun.spawnSync(["bash", join(dir, "guest-kernel.sh"), out], {
    env: { PATH: `${dir}:${process.env.PATH}`, ...env },
  });
  return {
    exitCode: run.exitCode,
    kernel: existsSync(out) ? readFileSync(out, "utf8") : null,
    leftover: existsSync(`${out}.tmp`),
  };
}

describe("guest-kernel.sh", () => {
  it("provides the published kernel when the recipe is the pinned one", () => {
    for (const arch of ["x86_64", "aarch64"]) {
      expect(provide({ arch })).toEqual({ exitCode: 0, kernel: PUBLISHED, leftover: false });
    }
  });

  it("refuses a published kernel that does not match its checksum, and builds none", () => {
    const result = provide({ served: "tampered\n" });
    expect(result).toEqual({ exitCode: 1, kernel: null, leftover: false });
  });

  it("builds from source when the published kernel is not the one asked for, or is out of reach", () => {
    const cases: Record<string, Setup> = {
      "changed recipe": { recipe: `${RECIPE}# changed\n` },
      "other architecture": { arch: "riscv64" },
      "recipe override": { env: { KERNEL_VERSION: "6.1.103" } },
      "failed download": { served: null },
    };
    for (const [name, setup] of Object.entries(cases)) {
      const built = { exitCode: 0, kernel: "built\n", leftover: false };
      expect({ name, ...provide(setup) }).toEqual({ name, ...built });
    }
  });
});
