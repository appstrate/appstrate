// SPDX-License-Identifier: Apache-2.0

/**
 * Build the runtime image PAIR — `appstrate-mcp-runner-pi` + `appstrate-sidecar`.
 *
 * ## Why one command builds two images
 *
 * `SIDECAR_IMAGE` and `RUNNER_IMAGE_PI` are a **version contract**, not two
 * independent artifacts: the sidecar starts the `pi` runner and speaks MCP to
 * the sandbox server it executes, and both halves evolve in the same commit.
 * A pair built from two different commits starts normally and then fails
 * sandbox runs with a message that names neither image.
 *
 * The pair is the only buildable unit: on a dev host, where images are rebuilt
 * by hand, a command building one half would leave the other silently weeks
 * behind. The other MCP runner images are built by `docker:build:runners`.
 *
 * ## Build stamp
 *
 * Both images carry `org.opencontainers.image.revision`, fed from this repo's
 * git HEAD. The platform compares the two revisions after pre-pulling at boot
 * and warns when they differ (`services/orchestrator/runtime-image-pair.ts`).
 * Without a stamp both labels read `unknown`, compare equal, and a mismatched
 * pair stays invisible.
 *
 * CI does not use this script: release.yml gets the same label from
 * metadata-action, preview.yml from its own `BUILD_REVISION` build-arg.
 */

import { resolve, dirname } from "node:path";

const ROOT = resolve(dirname(Bun.fileURLToPath(import.meta.url)), "..");

interface RuntimeImage {
  readonly tag: string;
  readonly dockerfile: string;
}

/**
 * The pair, in build order. Sidecar second because it is the smaller build:
 * when the runner build fails the sidecar is skipped, which leaves the previous
 * (matching) pair on the host rather than a half-updated one.
 */
const IMAGES: readonly RuntimeImage[] = [
  { tag: "appstrate-mcp-runner-pi", dockerfile: "sandbox/runners/pi/Dockerfile" },
  { tag: "appstrate-sidecar", dockerfile: "sandbox/sidecar/Dockerfile" },
];

async function git(...args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd: ROOT, stdout: "pipe", stderr: "ignore" });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return proc.exitCode === 0 ? out.trim() : "";
}

/**
 * Build revision for this working tree: the short HEAD sha, suffixed
 * `-dirty` when there are uncommitted changes. Falls back to `unknown` outside
 * a git checkout (tarball export), which is exactly the pre-stamp behaviour —
 * degraded, never wrong.
 */
async function resolveRevision(): Promise<string> {
  const sha = await git("rev-parse", "--short=12", "HEAD");
  if (!sha) return "unknown";
  const dirty = await git("status", "--porcelain");
  return dirty ? `${sha}-dirty` : sha;
}

async function buildImage(image: RuntimeImage, buildArgs: readonly string[]): Promise<void> {
  const args = [
    "build",
    ...buildArgs.flatMap((arg) => ["--build-arg", arg]),
    "-t",
    image.tag,
    "-f",
    resolve(ROOT, image.dockerfile),
    ROOT,
  ];

  console.log(`\n→ docker build ${image.tag} (${image.dockerfile})`);
  // stdio inherited: BuildKit's progress UI is the whole point of watching a
  // docker build, and swallowing it to re-print at the end would lose it.
  const proc = Bun.spawn(["docker", ...args], {
    cwd: ROOT,
    stdout: "inherit",
    stderr: "inherit",
    stdin: "inherit",
  });
  await proc.exited;
  if (proc.exitCode !== 0) {
    throw new Error(`docker build failed for ${image.tag} (exit ${proc.exitCode})`);
  }
}

const revision = await resolveRevision();

// `BUILD_VERSION` is deliberately not fed: a local build has no release
// version, and nothing reads `org.opencontainers.image.version` — the pair
// check compares `.revision`. It stays at the Dockerfiles' "unknown" default,
// which is the honest answer.
const buildArgs = [`BUILD_REVISION=${revision}`, `BUILD_CREATED=${new Date().toISOString()}`];

console.log(`Building runtime image pair — revision ${revision}`);

for (const image of IMAGES) {
  await buildImage(image, buildArgs);
}

console.log(
  `\n✓ runtime image pair built from revision ${revision}: ${IMAGES.map((i) => i.tag).join(", ")}`,
);
