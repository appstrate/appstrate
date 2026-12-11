// SPDX-License-Identifier: Apache-2.0

/**
 * Container e2e — the `docker-archive` workspace backend against the real Docker engine. The
 * workspace is a volume mounted, alone, in the holder the platform creates (`createWorkspaceHolder`:
 * the empty-rootfs image, never started, read-only, no network); a second container standing for
 * the runner (the `pi` runner image, {@link RUNNER_USER}) plants links and races the gateway in the
 * same volume. Listings walk the sidecar's own mount of the volume, which only the sidecar container
 * has: `sandbox-runner-docker.e2e.test.ts` lists through it.
 *
 * Gated like the other container e2e suites (`TEST_DOCKER=1` locally, always in CI). Image:
 *   RUNNER_IMAGE_PI   (default appstrate-mcp-runner-pi:latest)
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { RUNNER_USER, WORKSPACE_GATEWAY_LIMITS } from "@appstrate/core/sidecar-types";
import { docker, resolveContainerE2eGate } from "./helpers/container-e2e.ts";
import { createWorkspaceHolder } from "../../../apps/api/src/services/docker.ts";
import { dockerEngineFetch } from "../docker-engine.ts";
import {
  createDockerArchiveBackend,
  type ReadOutcome,
  type WriteBody,
} from "../workspace-gateway.ts";

const RUNNER_IMAGE = process.env.RUNNER_IMAGE_PI ?? "appstrate-mcp-runner-pi:latest";
const { run: RUN } = resolveContainerE2eGate("workspace-gateway-docker.e2e", [RUNNER_IMAGE]);

const tag = `wsgw-e2e-${process.pid}-${Date.now()}`;
const LABEL = `dev.appstrate.test=${tag}`;
const runId = `run_${tag.replaceAll("-", "_")}`;
const fullRunId = `${runId}_full`;
const volume = `${tag}-ws`;
/** A workspace of 1 MiB, to fill. */
const fullVolume = `${tag}-full`;
let holder = "";
let fullHolder = "";
const RUNNER = `${RUNNER_USER.uid}:${RUNNER_USER.gid}`;

/** Run `script` as the runner with `vol` (the workspace by default) at /workspace. */
function asRunner(script: string, detach = false, vol = volume) {
  return docker([
    "run",
    ...(detach ? ["-d"] : ["--rm"]),
    "--label",
    LABEL,
    "--network",
    "none",
    "--user",
    RUNNER,
    "-v",
    `${vol}:/workspace`,
    "--entrypoint",
    "sh",
    RUNNER_IMAGE,
    "-c",
    script,
  ]);
}

/** A write body of `bytes`, its size declared. */
function body(bytes: Uint8Array | string): WriteBody {
  const raw = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  return { size: raw.length, stream: new Blob([raw]).stream() };
}

/**
 * The whole content of a read, or `false` when it was refused or cut (the engine ends the archive
 * early when the file shrinks while it is read).
 */
async function readText(outcome: ReadOutcome): Promise<string | false> {
  return outcome.ok
    ? new Response(outcome.file.stream()).text().catch(() => false as const)
    : false;
}

/** The workspace root owned by the runner, as the platform's init step leaves it. */
function chownRoot(vol: string) {
  const res = docker([
    "run",
    "--rm",
    "--label",
    LABEL,
    "-v",
    `${vol}:/workspace`,
    "--user",
    "0:0",
    "--entrypoint",
    "chown",
    RUNNER_IMAGE,
    RUNNER,
    "/workspace",
  ]);
  expect(res.status, res.stderr).toBe(0);
}

describe.skipIf(!RUN)("workspace gateway — docker-archive backend on the real engine", () => {
  const backend = () =>
    createDockerArchiveBackend({ container: holder, root: "/workspace" }, dockerEngineFetch());

  beforeAll(async () => {
    expect(docker(["volume", "create", "--label", LABEL, volume]).status).toBe(0);
    expect(
      docker([
        "volume",
        "create",
        "--label",
        LABEL,
        "--opt",
        "type=tmpfs",
        "--opt",
        "device=tmpfs",
        "--opt",
        "o=size=1m",
        fullVolume,
      ]).status,
    ).toBe(0);
    // A tmpfs volume keeps its files only while a container has it mounted: a running container
    // pins it, as the sidecar does in production.
    const pin = asRunner("sleep 600", true, fullVolume);
    expect(pin.status, pin.stderr).toBe(0);
    chownRoot(volume);
    chownRoot(fullVolume);
    holder = await createWorkspaceHolder(runId, volume, "/workspace");
    fullHolder = await createWorkspaceHolder(fullRunId, fullVolume, "/workspace");
  });

  afterAll(() => {
    for (const filter of [LABEL, `appstrate.run=${runId}`, `appstrate.run=${fullRunId}`]) {
      const leftovers = docker(["ps", "-aq", "--filter", `label=${filter}`]).stdout.trim();
      if (leftovers) docker(["rm", "-f", ...leftovers.split("\n")]);
    }
    docker(["volume", "rm", "-f", volume, fullVolume]);
  });

  it("a gateway write is a runner-owned file the runner reads; a runner write is what the gateway reads", async () => {
    expect(await backend().write(["from-gateway", "deep", "a.txt"], body("g1"))).toEqual({
      ok: true,
      size: 2,
    });
    const seen = asRunner(
      "cd /workspace/from-gateway && stat -c '%u:%g %a' . deep deep/a.txt && cat deep/a.txt",
    );
    expect(seen.stdout.trim().split("\n")).toEqual([
      `${RUNNER} 755`,
      `${RUNNER} 755`,
      `${RUNNER} 644`,
      "g1",
    ]);
    // The runner appends to and deletes what the gateway wrote, and adds to the directories it made.
    const edited = asRunner(
      "cd /workspace/from-gateway && echo r2 >> deep/a.txt && cat deep/a.txt && rm deep/a.txt && " +
        "printf s > deep/sibling && printf t > top && ls deep && " +
        "mkdir -p /workspace/r && printf r1 > /workspace/r/b.txt",
    );
    expect(edited.status, edited.stderr).toBe(0);
    expect(edited.stdout.trim().split("\n")).toEqual(["g1r2", "sibling"]);
    expect(await readText(await backend().read(["r", "b.txt"]))).toBe("r1");
  });

  it("refuses to read a final symlink, wherever it points; a write replaces the link, never follows it", async () => {
    asRunner(
      "ln -sfn /etc/passwd /workspace/abs && ln -sfn ../../../../etc/passwd /workspace/rel && ln -sfn r/b.txt /workspace/inside",
    );
    for (const name of ["abs", "rel", "inside"]) {
      expect(await backend().read([name])).toEqual({ ok: false, failure: "refused" });
    }
    // The engine extracts over the link: `abs` becomes the runner's regular file in the workspace.
    expect(await backend().write(["abs"], body("x"))).toEqual({
      ok: true,
      size: 1,
    });
    const after = asRunner(
      "test -f /workspace/abs && ! test -L /workspace/abs && cat /workspace/abs",
    );
    expect(after.stdout).toBe("x");
  });

  it("a symlinked directory on the way reaches nothing outside the volume: no byte read, no write", async () => {
    asRunner(
      "ln -sfn / /workspace/root && ln -sfn /tmp /workspace/tmp && ln -sfn ../.. /workspace/up",
    );
    // Whatever the engine resolves the link against, nothing outside the volume answers a byte: the
    // holder's own rootfs is the empty image plus the engine's 0-byte placeholders.
    for (const path of [
      ["root", "etc", "passwd"],
      ["root", "proc", "self", "environ"],
      ["root", "etc", "hostname"],
      ["up", "etc", "resolv.conf"],
    ]) {
      const read = await readText(await backend().read(path));
      expect(read === false ? "" : read, path.join("/")).toBe("");
    }
    for (const path of [
      ["tmp", "planted"],
      ["root", "planted"],
      ["up", "etc", "planted"],
    ]) {
      const written = await backend().write(path, body("x"));
      expect(written.ok, path.join("/")).toBe(false);
    }
  });

  it("reads a hard link as the workspace file it is (a link cannot reach into the volume from outside)", async () => {
    asRunner("printf h > /workspace/orig && ln /workspace/orig /workspace/hard");
    expect(await readText(await backend().read(["hard"]))).toBe("h");
  });

  it("a directory swapped for a symlink while the gateway reads never yields a byte from outside the volume", async () => {
    asRunner(
      "mkdir -p /workspace/real && printf inside > /workspace/real/f && rm -rf /workspace/d",
    );
    const racer = asRunner(
      "end=$(( $(date +%s) + 8 )); while [ $(date +%s) -lt $end ]; do " +
        "rm -rf /workspace/d; ln -s / /workspace/d; rm -f /workspace/d; " +
        "ln -s /workspace/real /workspace/d; rm -f /workspace/d; mkdir /workspace/d; printf inside > /workspace/d/f; done",
      true,
    );
    expect(racer.status, racer.stderr).toBe(0);
    const outside: string[] = [];
    let insideReads = 0;
    const deadline = Date.now() + 6_000;
    while (Date.now() < deadline) {
      const read = await readText(await backend().read(["d", "f"]));
      if (read !== false) {
        if (read === "inside") insideReads++;
        else outside.push(read);
      }
      for (const path of [
        ["d", "etc", "hostname"],
        ["d", ".dockerenv"],
      ]) {
        const probe = await readText(await backend().read(path));
        if (probe) outside.push(probe);
      }
    }
    expect(outside).toEqual([]);
    expect(insideReads).toBeGreaterThan(0);
  }, 30_000);

  it("refuses a file over the cap from the engine's header", async () => {
    asRunner("head -c 2048 /dev/zero > /workspace/big");
    const small = createDockerArchiveBackend(
      { container: holder, root: "/workspace" },
      dockerEngineFetch(),
      { ...WORKSPACE_GATEWAY_LIMITS, fileMaxBytes: 1024 },
    );
    expect(await small.read(["big"])).toEqual({ ok: false, failure: "too_large" });
  });

  it("reads and writes multi-byte names at every depth, a long one included", async () => {
    const long = `${"é".repeat(60)}.txt`;
    asRunner(
      `mkdir -p /workspace/nb/dé/日本 && printf e > /workspace/nb/é.txt && ` +
        `printf l > "/workspace/nb/dé/日本/${long}"`,
    );
    expect(await readText(await backend().read(["nb", "dé", "日本", long]))).toBe("l");
    expect((await backend().write(["nb", "ü", `${"ö".repeat(80)}.md`], body("w"))).ok).toBe(true);
    const back = asRunner(`cat "/workspace/nb/ü/${"ö".repeat(80)}.md"`);
    expect(back.stdout).toBe("w");
  });

  it("a write leaves an existing directory as it was; the new file is dated now", async () => {
    asRunner(
      "mkdir -p /workspace/keep && chmod 700 /workspace/keep && touch -d '2001-01-01 00:00:00' /workspace/keep",
    );
    const before = asRunner("stat -c '%u:%g %a %Y' /workspace/keep").stdout.trim();
    expect(before).toBe(`${RUNNER} 700 978307200`);
    const now = Math.floor(Date.now() / 1000);
    expect((await backend().write(["keep", "f.txt"], body("f"))).ok).toBe(true);
    const after = asRunner(
      "stat -c '%u:%g %a %Y' /workspace/keep && stat -c '%Y' /workspace/keep/f.txt",
    )
      .stdout.trim()
      .split("\n");
    // Adding a file moves the directory's mtime (the kernel's doing); owner and mode stay.
    expect(after[0]!.split(" ").slice(0, 2)).toEqual([RUNNER, "700"]);
    expect(Number(after[1])).toBeGreaterThanOrEqual(now - 5);
  });

  it("a write that fills the workspace answers workspace_full, leaves the file empty, and the next call works", async () => {
    const full = createDockerArchiveBackend(
      { container: fullHolder, root: "/workspace" },
      dockerEngineFetch(),
    );
    const written = await full.write(["big.bin"], body(new Uint8Array(2 * 1024 * 1024)));
    expect(written).toEqual({ ok: false, failure: "workspace_full" });
    expect(asRunner("stat -c %s /workspace/big.bin", false, fullVolume).stdout.trim()).toBe("0");
    // The space is back, and the following calls (each on a connection of its own) succeed.
    expect(await full.write(["small.txt"], body("ok"))).toEqual({ ok: true, size: 2 });
    expect(await readText(await full.read(["small.txt"]))).toBe("ok");
    expect(asRunner("ls /workspace", false, fullVolume).stdout.trim().split("\n")).toEqual([
      "big.bin",
      "small.txt",
    ]);
  });
});
