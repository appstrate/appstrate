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
 *   - `parseMigrationRefusalDataScripts` / `migrationRefusalDataScripts`:
 *     a migration's refusal that names a data script of this release is
 *     read from the `migrate` container's last run, against the refusals
 *     the chain in `packages/db/drizzle` really raises.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm, readFile, readdir, stat, writeFile, chmod } from "node:fs/promises";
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
  migrationRefusalDataScripts,
  parseMigrationRefusalDataScripts,
  parsePendingDataScripts,
  stopAppstrateService,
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

const DRIZZLE_DIR = join(import.meta.dir, "..", "..", "..", "..", "packages", "db", "drizzle");

/** The statement of migration `tag` that holds its refusals: its first. */
async function refusalStatement(tag: string): Promise<string> {
  const sql = await readFile(join(DRIZZLE_DIR, `${tag}.sql`), "utf8");
  return sql.split("--> statement-breakpoint")[0]!;
}

/** Each `RAISE EXCEPTION` message of `sql` as PostgreSQL raises it, every `%` filled with `1`. */
function raisedMessages(sql: string): string[] {
  return [...sql.matchAll(/RAISE EXCEPTION '((?:[^']|'')*)'/g)].map((match) =>
    match[1]!.replaceAll("''", "'").replaceAll("%", "1"),
  );
}

/**
 * What `bun packages/db/src/migrate.ts` prints when `statement` raises `message`, in the shape
 * captured from a PostgreSQL refusal of `0135`: drizzle's error quotes the failed statement
 * twice, then the driver's error carries the raised message.
 */
function migrateOutput(statement: string, message: string): string {
  return (
    `{"level":30,"time":1797721507766,"msg":"Running migrations..."}\n` +
    `error: Failed query: ${statement}\nparams: \n  query: ${JSON.stringify(statement)},\n params: [],\n\n` +
    `      at queryWithCache (/app/node_modules/drizzle-orm/pg-core/session.js:41:15)\n\n` +
    `PostgresError: ${message}\n severity_local: "ERROR",\n   severity: "ERROR",\n` +
    `      where: "PL/pgSQL function inline_code_block line 13 at RAISE",\n       code: "P0001"\n`
  );
}

describe("parseMigrationRefusalDataScripts", () => {
  const SCRIPT_0073 = "scripts/migration/0073-org-tool-approvals.ts";
  // The text `0135_org_tool_governance.sql` raises, its two counts filled.
  const REFUSAL_0135 =
    "1 space tool approval(s) and 1 duplicate unread tool review notice(s) remain: run scripts/migration/0073-org-tool-approvals.ts --apply with this release (app stopped), then migrate again";

  it("names the script drizzle 0135 refuses on", async () => {
    const statement = await refusalStatement("0135_org_tool_governance");
    expect(raisedMessages(statement)).toEqual([REFUSAL_0135]);
    expect(parseMigrationRefusalDataScripts(migrateOutput(statement, REFUSAL_0135))).toEqual([
      SCRIPT_0073,
    ]);
  });

  it("names a script once, however many times the output carries the refusal", () => {
    expect(
      parseMigrationRefusalDataScripts(`PostgresError: ${REFUSAL_0135}\ncause: ${REFUSAL_0135}\n`),
    ).toEqual([SCRIPT_0073]);
  });

  it("reads the statement the error quotes as no refusal when something else made it fail", async () => {
    // `0128` raises two refusals from one block: below the upgrade floor, the error still quotes
    // the block, and with it the words of the refusal that was not raised.
    const statement = await refusalStatement("0128_space_reach");
    const [belowFloor, needsScript] = raisedMessages(statement);
    expect(belowFloor).toContain("below the upgrade floor");
    expect(parseMigrationRefusalDataScripts(migrateOutput(statement, belowFloor!))).toBeNull();
    expect(parseMigrationRefusalDataScripts(migrateOutput(statement, needsScript!))).toEqual([
      "scripts/migration/0069-prepare-space-reach.ts",
    ]);
  });

  it("answers null for a refusal this release's image cannot clear", async () => {
    // A script kept at an earlier release's tag, and a `.sql` file run with psql.
    for (const tag of [
      "0134_drop_oauth_client_space_id",
      "0080_integration_connections_end_user_not_shared",
    ]) {
      const statement = await refusalStatement(tag);
      const [message] = raisedMessages(statement);
      expect(message).toContain("scripts/migration/");
      expect(parseMigrationRefusalDataScripts(migrateOutput(statement, message!))).toBeNull();
    }
  });

  it("answers null for output that holds no refusal", () => {
    expect(
      parseMigrationRefusalDataScripts(
        'PostgresError: relation "integration_tool_approvals" does not exist\n',
      ),
    ).toBeNull();
    expect(parseMigrationRefusalDataScripts("")).toBeNull();
  });

  it("tells apart every refusal of the chain that names a TypeScript data script", async () => {
    const files = (await readdir(DRIZZLE_DIR)).filter((file) => file.endsWith(".sql")).sort();
    const recognised: string[] = [];
    for (const file of files) {
      const sql = await readFile(join(DRIZZLE_DIR, file), "utf8");
      // The SQL alone is what an error quotes: it never reads as a raised refusal.
      expect([file, parseMigrationRefusalDataScripts(sql)]).toEqual([file, null]);
      for (const message of raisedMessages(sql)) {
        if (!/scripts\/migration\/[\w.-]+\.ts/.test(message)) continue;
        const scripts = parseMigrationRefusalDataScripts(`PostgresError: ${message}\n`);
        // Either the refusal names the applying release's script, or the tag that holds it.
        if (scripts === null) expect(message).toMatch(/from the release tag v\d/);
        else recognised.push(`${file}: ${scripts.join(", ")}`);
      }
    }
    expect(recognised).toEqual([
      "0128_space_reach.sql: scripts/migration/0069-prepare-space-reach.ts",
      "0135_org_tool_governance.sql: scripts/migration/0073-org-tool-approvals.ts",
    ]);
  });
});

/**
 * A `docker` on PATH that answers the calls of `migrationRefusalDataScripts` and
 * `stopAppstrateService`, and appends each call's arguments to `<dir>/calls`.
 */
async function mkDockerShim(
  dir: string,
  opts: { container?: string; logsStderr?: string; stopExit?: number; scriptMissing?: boolean },
): Promise<void> {
  await mkShim(
    dir,
    "docker",
    `#!/usr/bin/env bash
echo "$*" >> "${dir}/calls"
case "$*" in
  "compose --project-name appstrate-x ps --all --quiet migrate") echo "${opts.container ?? ""}" ;;
  "inspect --format {{.State.StartedAt}} c0ffee") echo "2026-12-19T23:03:36.602854073Z" ;;
  "logs --since 2026-12-19T23:03:36.602854073Z c0ffee")
    echo '{"level":30,"msg":"Running migrations..."}'
    cat >&2 <<'EOF'
${opts.logsStderr ?? ""}
EOF
    ;;
  "compose --project-name appstrate-x run --rm --no-deps -T appstrate test -f "*) exit ${opts.scriptMissing ? 1 : 0} ;;
  "compose --project-name appstrate-x stop appstrate") exit ${opts.stopExit ?? 0} ;;
  *) echo "unexpected docker call: $*" >&2; exit 64 ;;
esac
`,
  );
  process.env.PATH = `${dir}:${originalPath}`;
}

describe("migrationRefusalDataScripts", () => {
  const refusal =
    "PostgresError: 3 space tool approval(s) and 0 duplicate unread tool review notice(s) remain: run scripts/migration/0073-org-tool-approvals.ts --apply with this release (app stopped), then migrate again";

  it("reads the refusal from what the migrate container printed since it last started", async () => {
    if (platform() === "win32") return;
    const shimDir = join(workDir, "shim-refusal");
    await mkDockerShim(shimDir, { container: "c0ffee", logsStderr: refusal });
    expect(await migrationRefusalDataScripts(workDir, "appstrate-x")).toEqual([
      "scripts/migration/0073-org-tool-approvals.ts",
    ]);
    expect((await readFile(join(shimDir, "calls"), "utf8")).trim().split("\n")).toEqual([
      "compose --project-name appstrate-x ps --all --quiet migrate",
      "inspect --format {{.State.StartedAt}} c0ffee",
      "logs --since 2026-12-19T23:03:36.602854073Z c0ffee",
      "compose --project-name appstrate-x run --rm --no-deps -T appstrate test -f scripts/migration/0073-org-tool-approvals.ts",
    ]);
  });

  it("answers null when the new image does not carry the script the refusal names", async () => {
    if (platform() === "win32") return;
    const shimDir = join(workDir, "shim-script-missing");
    await mkDockerShim(shimDir, { container: "c0ffee", logsStderr: refusal, scriptMissing: true });
    expect(await migrationRefusalDataScripts(workDir, "appstrate-x")).toBeNull();
  });

  it("answers null when the last run failed on something else", async () => {
    if (platform() === "win32") return;
    const shimDir = join(workDir, "shim-other");
    await mkDockerShim(shimDir, {
      container: "c0ffee",
      logsStderr: 'PostgresError: relation "spaces" does not exist',
    });
    expect(await migrationRefusalDataScripts(workDir, "appstrate-x")).toBeNull();
  });

  it("answers null when the project has no migrate container", async () => {
    if (platform() === "win32") return;
    const shimDir = join(workDir, "shim-none");
    await mkDockerShim(shimDir, {});
    expect(await migrationRefusalDataScripts(workDir, "appstrate-x")).toBeNull();
    expect((await readFile(join(shimDir, "calls"), "utf8")).trim().split("\n")).toEqual([
      "compose --project-name appstrate-x ps --all --quiet migrate",
    ]);
  });
});

describe("stopAppstrateService", () => {
  it("stops the appstrate service of the project", async () => {
    if (platform() === "win32") return;
    const shimDir = join(workDir, "shim-stop");
    await mkDockerShim(shimDir, {});
    await stopAppstrateService(workDir, "appstrate-x");
    expect((await readFile(join(shimDir, "calls"), "utf8")).trim()).toBe(
      "compose --project-name appstrate-x stop appstrate",
    );
  });

  it("throws when the service cannot be stopped", async () => {
    if (platform() === "win32") return;
    await mkDockerShim(join(workDir, "shim-stop-fails"), { stopExit: 1 });
    await expect(stopAppstrateService(workDir, "appstrate-x")).rejects.toThrow(
      "docker compose stop appstrate failed with exit code 1",
    );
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
