// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for `lib/install/tier123.ts`.
 *
 * Covers the Docker-tier install primitives:
 *   - `writeComposeFile`: the embedded per-tier YAML is materialized
 *     correctly (tier 1 = postgres only, tier 2 = + redis, tier 3 = + minio).
 *   - `writeEnvFile`: `.env` is written with 0600 mode so it survives
 *     backup-tool indexing without leaking BETTER_AUTH_SECRET.
 *   - `assertDockerAvailable`: when `docker` is absent from PATH it
 *     raises `DockerMissingError`, and when a fake `docker` on PATH
 *     returns 0 the probe resolves cleanly. Uses a scratch PATH pointing
 *     at a tmpdir with an executable shim — no real docker required.
 *   - `waitForAppstrate`: resolves when `waitForHttp` returns true,
 *     throws a helpful message otherwise. Exercised indirectly via the
 *     real `fetch` stub because `waitForHttp` lives in `./os.ts`.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm, readFile, stat, writeFile, chmod } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir, platform } from "node:os";
import {
  writeComposeFile,
  writeEnvFile,
  assertDockerAvailable,
  checkDockerNetworkBudget,
  findRunningComposeProject,
  waitForAppstrate,
  DockerMissingError,
  dataScriptCommands,
  parsePendingDataScripts,
} from "../../src/lib/install/tier123.ts";

let workDir: string;
const originalPath = process.env.PATH;
const originalFetch = globalThis.fetch;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "appstrate-cli-tier123-"));
});

afterEach(async () => {
  process.env.PATH = originalPath;
  globalThis.fetch = originalFetch;
  await rm(workDir, { recursive: true, force: true });
});

describe("writeComposeFile", () => {
  it("writes tier 1 compose with postgres but no redis / minio", async () => {
    const dir = join(workDir, "t1");
    await writeComposeFile(dir, 1);
    const body = await readFile(join(dir, "docker-compose.yml"), "utf8");
    expect(body).toMatch(/^\s{2}postgres:/m);
    expect(body).not.toMatch(/^\s{2}redis:/m);
    expect(body).not.toMatch(/^\s{2}minio:/m);
  });

  it("writes tier 2 compose with postgres + redis, no minio", async () => {
    const dir = join(workDir, "t2");
    await writeComposeFile(dir, 2);
    const body = await readFile(join(dir, "docker-compose.yml"), "utf8");
    expect(body).toMatch(/^\s{2}postgres:/m);
    expect(body).toMatch(/^\s{2}redis:/m);
    expect(body).not.toMatch(/^\s{2}minio:/m);
  });

  it("writes tier 3 compose with postgres + redis + minio", async () => {
    const dir = join(workDir, "t3");
    await writeComposeFile(dir, 3);
    const body = await readFile(join(dir, "docker-compose.yml"), "utf8");
    expect(body).toMatch(/^\s{2}postgres:/m);
    expect(body).toMatch(/^\s{2}redis:/m);
    expect(body).toMatch(/^\s{2}minio:/m);
  });

  it("creates the install directory if missing (recursive mkdir)", async () => {
    const nested = join(workDir, "does", "not", "yet", "exist");
    await writeComposeFile(nested, 1);
    const body = await readFile(join(nested, "docker-compose.yml"), "utf8");
    expect(body.length).toBeGreaterThan(0);
  });
});

describe("writeEnvFile", () => {
  it("writes the body verbatim to <dir>/.env", async () => {
    const body = "FOO=bar\nBAZ=qux\n";
    await writeEnvFile(workDir, body);
    const round = await readFile(join(workDir, ".env"), "utf8");
    expect(round).toBe(body);
  });

  it("writes with 0600 mode so backup tools can't pick up the secrets", async () => {
    // Windows ACLs don't map cleanly to Unix chmod bits — skip the
    // assertion rather than flaky-test on `runs-on: windows-latest`.
    if (platform() === "win32") return;
    await writeEnvFile(workDir, "BETTER_AUTH_SECRET=deadbeef\n");
    const s = await stat(join(workDir, ".env"));

    expect(s.mode & 0o777).toBe(0o600);
  });
});

describe("assertDockerAvailable", () => {
  it("resolves when a docker shim on PATH exits 0", async () => {
    // Windows: `spawn` on a plain file without .cmd/.ps1 extension behaves
    // differently. Skip — we exercise the happy path on every Linux/macOS
    // runner already.
    if (platform() === "win32") return;
    const shimDir = join(workDir, "shim-ok");
    await mkShim(shimDir, "docker", "#!/usr/bin/env bash\nexit 0\n");
    process.env.PATH = `${shimDir}:${originalPath}`;
    await assertDockerAvailable();
  });

  it("throws DockerMissingError when docker is not on PATH", async () => {
    // Point PATH at an empty dir → `docker` resolves to nothing, spawn
    // emits ENOENT → runCommand returns ok:false → assertDockerAvailable
    // throws. Works cross-platform because an empty dir shadows system PATH.
    const emptyDir = join(workDir, "empty");
    await mkShim(emptyDir, ".keep", "");
    process.env.PATH = emptyDir;
    await expect(assertDockerAvailable()).rejects.toBeInstanceOf(DockerMissingError);
  });

  it("throws DockerMissingError when docker is present but the daemon is unreachable", async () => {
    if (platform() === "win32") return;
    const shimDir = join(workDir, "shim-daemon-down");
    // Mirrors the real `docker info` output when the daemon is down
    // (non-zero exit, stderr noise). assertDockerAvailable only cares
    // about the exit code.
    await mkShim(shimDir, "docker", "#!/usr/bin/env bash\necho daemon unreachable >&2\nexit 1\n");
    process.env.PATH = `${shimDir}:${originalPath}`;
    await expect(assertDockerAvailable()).rejects.toBeInstanceOf(DockerMissingError);
  });
});

describe("waitForAppstrate", () => {
  it("resolves when the app URL returns 2xx", async () => {
    globalThis.fetch = (async () => new Response("", { status: 200 })) as unknown as typeof fetch;
    await waitForAppstrate("http://127.0.0.1:65535", 500);
  });

  it("throws a helpful message when the timeout elapses", async () => {
    globalThis.fetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    await expect(waitForAppstrate("http://127.0.0.1:65535", 50)).rejects.toThrow(
      /did not become healthy/i,
    );
  });
});

describe("DockerMissingError", () => {
  it("carries a user-facing install hint", () => {
    const err = new DockerMissingError();
    expect(err.name).toBe("DockerMissingError");
    expect(err.message).toMatch(/Docker Desktop/i);
    expect(err.message).toMatch(/Tier 0/i);
  });
});

describe("findRunningComposeProject", () => {
  // `docker compose ls --all --format json` emits a JSON array on
  // modern Compose and NDJSON on older builds; the implementation
  // must parse both. Each test installs a shim that stubs the exact
  // stdout shape we want `findRunningComposeProject` to see.
  it("returns the matching project (array-shaped stdout, modern Compose)", async () => {
    if (platform() === "win32") return;
    const shimDir = join(workDir, "shim-array");
    await mkShim(
      shimDir,
      "docker",
      `#!/usr/bin/env bash\ncat <<'JSON'\n[{"Name":"appstrate-dev-11111111","Status":"running","ConfigFiles":"/home/bob/dev/docker-compose.yml"}]\nJSON\n`,
    );
    process.env.PATH = `${shimDir}:${originalPath}`;
    const hit = await findRunningComposeProject("appstrate-dev-11111111");
    expect(hit).not.toBeNull();
    expect(hit?.name).toBe("appstrate-dev-11111111");
    expect(hit?.configFiles).toEqual(["/home/bob/dev/docker-compose.yml"]);
  });

  it("returns the matching project (NDJSON stdout, older Compose)", async () => {
    if (platform() === "win32") return;
    const shimDir = join(workDir, "shim-ndjson");
    await mkShim(
      shimDir,
      "docker",
      `#!/usr/bin/env bash\ncat <<'JSON'\n{"Name":"other","Status":"running","ConfigFiles":"/tmp/unrelated/docker-compose.yml"}\n{"Name":"appstrate-prod-22222222","Status":"running","ConfigFiles":"/home/bob/prod/docker-compose.yml"}\nJSON\n`,
    );
    process.env.PATH = `${shimDir}:${originalPath}`;
    const hit = await findRunningComposeProject("appstrate-prod-22222222");
    expect(hit?.configFiles).toEqual(["/home/bob/prod/docker-compose.yml"]);
  });

  it("returns null when no project matches the exact name", async () => {
    if (platform() === "win32") return;
    const shimDir = join(workDir, "shim-nomatch");
    await mkShim(shimDir, "docker", `#!/usr/bin/env bash\necho '[]'\n`);
    process.env.PATH = `${shimDir}:${originalPath}`;
    const hit = await findRunningComposeProject("appstrate-dev-11111111");
    expect(hit).toBeNull();
  });

  it("does not substring-match — a neighbour project named `appstrate` is not reported for `appstrate-dev-…`", async () => {
    // Exact-name match is the whole point: the pre-#167 bug was that
    // filtering by prefix adopted every project whose name contained
    // "appstrate", including the one we were trying to install on top of.
    if (platform() === "win32") return;
    const shimDir = join(workDir, "shim-substring");
    await mkShim(
      shimDir,
      "docker",
      `#!/usr/bin/env bash\necho '[{"Name":"appstrate","Status":"running","ConfigFiles":"/etc/appstrate/docker-compose.yml"}]'\n`,
    );
    process.env.PATH = `${shimDir}:${originalPath}`;
    const hit = await findRunningComposeProject("appstrate-dev-11111111");
    expect(hit).toBeNull();
  });

  it("returns null on docker CLI failure instead of throwing", async () => {
    if (platform() === "win32") return;
    const shimDir = join(workDir, "shim-fail");
    await mkShim(shimDir, "docker", `#!/usr/bin/env bash\nexit 2\n`);
    process.env.PATH = `${shimDir}:${originalPath}`;
    const hit = await findRunningComposeProject("appstrate-dev-11111111");
    expect(hit).toBeNull();
  });
});

describe("checkDockerNetworkBudget", () => {
  // Shim `docker network ls --format {{.Name}}` with controlled stdout so
  // we can drive the thresholding logic without a real Docker daemon.
  it("returns null when the host is below the warning threshold", async () => {
    if (platform() === "win32") return;
    const shimDir = join(workDir, "shim-low");
    await mkShim(
      shimDir,
      "docker",
      `#!/usr/bin/env bash\ncat <<'EOF'\nbridge\nhost\nnone\nmy-app_default\ncoolify\nEOF\n`,
    );
    process.env.PATH = `${shimDir}:${originalPath}`;
    const budget = await checkDockerNetworkBudget();
    expect(budget).toBeNull();
  });

  it("returns used + threshold when the host crosses the warning line", async () => {
    if (platform() === "win32") return;
    const shimDir = join(workDir, "shim-high");
    const names = ["bridge", "host", "none"];
    for (let i = 0; i < 30; i++) names.push(`proj-${i}`);
    await mkShim(shimDir, "docker", `#!/usr/bin/env bash\ncat <<'EOF'\n${names.join("\n")}\nEOF\n`);
    process.env.PATH = `${shimDir}:${originalPath}`;
    const budget = await checkDockerNetworkBudget();
    expect(budget).not.toBeNull();
    expect(budget?.used).toBe(30);
    expect(budget?.threshold).toBe(25);
  });

  it("returns null when docker exits non-zero (daemon down / cli missing)", async () => {
    if (platform() === "win32") return;
    const shimDir = join(workDir, "shim-err");
    await mkShim(shimDir, "docker", `#!/usr/bin/env bash\necho "daemon unreachable" >&2\nexit 1\n`);
    process.env.PATH = `${shimDir}:${originalPath}`;
    const budget = await checkDockerNetworkBudget();
    expect(budget).toBeNull();
  });

  it("does not count built-in networks (bridge/host/none) toward the budget", async () => {
    if (platform() === "win32") return;
    const shimDir = join(workDir, "shim-builtins");
    // 24 custom networks + 3 built-ins — total 27 lines, but only 24 count.
    const names = ["bridge", "host", "none"];
    for (let i = 0; i < 24; i++) names.push(`proj-${i}`);
    await mkShim(shimDir, "docker", `#!/usr/bin/env bash\ncat <<'EOF'\n${names.join("\n")}\nEOF\n`);
    process.env.PATH = `${shimDir}:${originalPath}`;
    const budget = await checkDockerNetworkBudget();
    expect(budget).toBeNull();
  });
});

async function mkShim(dir: string, name: string, body: string): Promise<void> {
  await (await import("node:fs/promises")).mkdir(dir, { recursive: true });
  const path = join(dir, name);
  await writeFile(path, body);
  if (body.length > 0) await chmod(path, 0o755);
}

describe("parsePendingDataScripts", () => {
  // The platform's boot failure, as its JSON log line carries it.
  const refusal = JSON.stringify({
    level: "error",
    msg: "Boot failed — exiting",
    error:
      "Error: Pending one-off data script(s):\n" +
      "- scripts/migration/0071-declare-sandbox.ts (on upgrading to this release): 3 pending. " +
      "Stored agents do not declare `@appstrate/sandbox` (…). To clear it: run `bun scripts/migration/0071-declare-sandbox.ts` (dry run).\n" +
      "Refusing to boot until each script above has run: run them, then restart.\n    at assertNoPendingDataScripts",
  });

  it("names each script of the last refusal once, however many restarts logged it", () => {
    expect(parsePendingDataScripts(`${refusal}\n${refusal}\n`)).toEqual([
      "scripts/migration/0071-declare-sandbox.ts",
    ]);
  });

  it("answers null for logs that hold no such refusal", () => {
    expect(
      parsePendingDataScripts('{"level":"error","msg":"Boot failed","error":"no key"}'),
    ).toBeNull();
  });
});

describe("dataScriptCommands", () => {
  it("runs each script as a dry run then applied, with the release's image, then starts the stack", () => {
    expect(
      dataScriptCommands("appstrate-x", ["scripts/migration/0071-declare-sandbox.ts"]),
    ).toEqual([
      "docker compose --project-name appstrate-x run --rm --no-deps appstrate bun scripts/migration/0071-declare-sandbox.ts",
      "docker compose --project-name appstrate-x run --rm --no-deps appstrate bun scripts/migration/0071-declare-sandbox.ts --apply",
      "docker compose --project-name appstrate-x up -d",
    ]);
  });
});
