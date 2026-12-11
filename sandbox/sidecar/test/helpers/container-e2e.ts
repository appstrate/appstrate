// SPDX-License-Identifier: Apache-2.0

/**
 * Shared plumbing for the sidecar's container e2e tests — the layer that runs the BUILT images
 * under the local Docker engine: the opt-in gate (docker present, images present, image platform
 * == daemon platform, #882), the `docker` call every suite goes through, and the container-log
 * dump that makes a failure diagnosable. Getting any of them subtly different is how a container
 * e2e silently stops running, so every suite shares this one definition.
 */

import { spawnSync, type SpawnSyncReturns } from "node:child_process";

/**
 * Opt-in gate: `TEST_DOCKER=1` locally, `CI=true` on GitHub Actions (set
 * automatically). Mirrors the rule in `apps/api/test/helpers/tier.ts`.
 */
const dockerEnabled = process.env.TEST_DOCKER === "1" || process.env.CI === "true";

function hasDocker(): boolean {
  try {
    return spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
}

/**
 * `os/arch` from a docker `--format` template (e.g. "linux/arm64"), or null
 * when the command fails (daemon down, image absent) or prints something
 * unexpected. Both templates below emit Go's GOOS/GOARCH vocabulary, so the
 * two results are directly comparable.
 */
function dockerPlatform(args: string[]): string | null {
  try {
    const out = spawnSync("docker", args, { encoding: "utf8" });
    if (out.status !== 0) return null;
    const platform = out.stdout.trim();
    return /^[a-z0-9]+\/[a-z0-9]+$/.test(platform) ? platform : null;
  } catch {
    return null;
  }
}

/** Platform the Docker engine runs containers on natively. */
function daemonPlatform(): string | null {
  return dockerPlatform(["version", "--format", "{{.Server.Os}}/{{.Server.Arch}}"]);
}

/** Platform a local image was built for, or null when the image is absent. */
function imagePlatform(image: string): string | null {
  return dockerPlatform(["image", "inspect", image, "--format", "{{.Os}}/{{.Architecture}}"]);
}

interface ContainerE2eGate {
  /** Whether the suite may run: docker up, every image present and native. */
  run: boolean;
  /** The engine's native platform, non-null whenever {@link run} is true. */
  daemon: string | null;
}

/**
 * Decide whether a container e2e that needs `images` can run, and warn (once,
 * at import time) with an actionable hint when it cannot.
 *
 * The containers in these suites run on the engine's native platform, so
 * the gate must check more than image presence: a bare `docker image inspect`
 * is architecture-blind, and an image built for another platform (e.g. an
 * amd64 build left over on an Apple Silicon host) would pass it and then fail
 * inside `docker run` with a misleading "pull access denied" (#882). Require
 * every image's platform to match the daemon's and skip honestly otherwise.
 */
export function resolveContainerE2eGate(label: string, images: string[]): ContainerE2eGate {
  const dockerPresent = dockerEnabled && hasDocker();
  const daemon = dockerPresent ? daemonPlatform() : null;
  // One `docker` process per image, so only probe when there is a daemon to
  // answer: with none, every inspect fails identically and the images are
  // unreachable by definition. Keeps a skipped suite at zero docker spawns.
  const platforms: { image: string; platform: string | null }[] =
    daemon === null
      ? images.map((image) => ({ image, platform: null }))
      : images.map((image) => ({ image, platform: imagePlatform(image) }));
  const run = daemon !== null && platforms.every(({ platform }) => platform === daemon);
  if (dockerEnabled && !run) {
    // Same remedy whether an image is absent or built for another platform:
    // build it natively.
    const hint =
      daemon !== null
        ? " — build natively: bun run docker:build:runtime (or, for one image," +
          ` docker build --platform ${daemon} -t <tag> -f <dockerfile> .)`
        : "";
    const seen = platforms
      .map(({ image, platform }) => `${image}=${platform ?? "absent"}`)
      .join(" ");
    console.warn(
      `[${label}] skipped — docker=${dockerPresent} ${seen} daemon=${daemon ?? "unknown"}${hint}`,
    );
  }
  return { run, daemon };
}

/** `docker` with string output. Every docker call in these suites goes here. */
export function docker(args: string[]): SpawnSyncReturns<string> {
  return spawnSync("docker", args, { encoding: "utf8" });
}

/** `docker logs` (stdout+stderr merged) for a container, for failure messages. */
export function dumpContainerLogs(containerName: string): string {
  const logs = docker(["logs", containerName]);
  return (logs.stdout ?? "") + (logs.stderr ?? "");
}
