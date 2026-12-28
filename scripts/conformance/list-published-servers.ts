// SPDX-License-Identifier: Apache-2.0

/**
 * Start the MCP servers their publishers release (`kind: "server"` in `published-catalog.ts`) and
 * write what each lists, for `run.ts --published-servers <dir>`:
 *
 *   bun scripts/conformance/list-published-servers.ts --out <dir> [--pkg <substr>]
 *
 * Always the latest release: a pin would list the catalog we already know. So this runs code nobody
 * here has read, and the monitor gives it a job of its own, without secrets or write permission.
 * On top of that no install script runs, and each server gets a temporary home and none of our
 * environment. No server is given an account, and none is asked for more than its tool list.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProbeEnv, probeStdioServer } from "./local-server-probe.ts";
import { readToolNames } from "./published-catalog.ts";
import { writeSnapshot } from "./snapshot.ts";

const START_TIMEOUT_MS = 60_000;
/** Twenty's image starts a database and seeds it. */
const TWENTY_START_TIMEOUT_MS = 300_000;

/** The Deno release mcpemails is run with (npm `deno`, the publisher's own package). */
const DENO = "deno@2.9.10";
const MCPEMAILS_SERVER =
  "https://raw.githubusercontent.com/Albretsen/MCPEmails/HEAD/supabase/functions/mcp-server/index.ts";

const TWENTY_IMAGE = "twentycrm/twenty-app-dev:latest";
/** Where Twenty publishes the API key of its seeded development workspace, the same everywhere. */
const TWENTY_DEV_KEY_SOURCE =
  "https://raw.githubusercontent.com/twentyhq/twenty/HEAD/.github/actions/spawn-twenty-app-dev-test/action.yml";

/** package id → list the tools of its publisher's server, in the empty directory `dir`. */
export const SERVERS: Record<string, (dir: string) => Promise<unknown>> = {
  // The `vision` tools are opt-in, and the package declares them.
  "@appstrate/playwright-mcp": (dir) =>
    listNpmServer(dir, "@playwright/mcp", "playwright-mcp", ["--headless", "--caps=vision"]),
  // Any token will do: the API is only called by a tool, and points nowhere here.
  "@appstrate/browserless": (dir) =>
    listNpmServer(dir, "@browserless.io/mcp", "browserless-mcp", [], {
      BROWSERLESS_TOKEN: "none",
      BROWSERLESS_API_URL: "http://127.0.0.1:9",
      ANALYTICS_ENABLED: "false",
      OTEL_SDK_DISABLED: "true",
    }),
  "@appstrate/mcpemails": listMcpemails,
  "@appstrate/twenty-mcp": listTwenty,
};

const isolatedEnv = (dir: string): Record<string, string> => ({ ...buildProbeEnv(), HOME: dir });

/** Run a command to its end, its output returned, a failure thrown. */
async function run(command: string[], options: { cwd?: string; env?: Record<string, string> }) {
  const proc = Bun.spawn(command, { ...options, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`${command.join(" ")} exited ${code}: ${stderr.slice(-500)}`);
  return stdout;
}

async function installFromNpm(dir: string, spec: string): Promise<void> {
  await Bun.write(join(dir, "package.json"), "{}");
  await run(["bun", "add", "--ignore-scripts", spec], { cwd: dir, env: isolatedEnv(dir) });
}

async function listNpmServer(
  dir: string,
  name: string,
  bin: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<unknown> {
  await installFromNpm(dir, `${name}@latest`);
  const probe = await probeStdioServer(["bun", join("node_modules/.bin", bin), ...args], {
    cwd: dir,
    env: { ...isolatedEnv(dir), ...env },
    timeoutMs: START_TIMEOUT_MS,
  });
  if (!probe.ok) throw new Error(probe.reason);
  return probe.toolNames;
}

/** The hosted server's own source, in the listing mode it has for directories: no key, no database. */
async function listMcpemails(dir: string): Promise<unknown> {
  await installFromNpm(dir, DENO);
  const address = `127.0.0.1:${freePort()}`;
  const proc = Bun.spawn(
    [
      "node_modules/.bin/deno",
      "run",
      "--no-prompt",
      "--no-lock",
      "--node-modules-dir=none",
      "--allow-env",
      `--allow-net=${address}`,
      MCPEMAILS_SERVER,
    ],
    {
      cwd: dir,
      env: {
        ...isolatedEnv(dir),
        DENO_SERVE_ADDRESS: `tcp:${address}`,
        MCP_INTROSPECTION_ONLY: "1",
      },
      stdout: "ignore",
      stderr: "ignore",
      // The npm command is a wrapper that does not pass a signal on: stop its group.
      detached: true,
    },
  );
  try {
    return await listOverHttp(`http://${address}/`, {}, START_TIMEOUT_MS);
  } finally {
    process.kill(-proc.pid);
  }
}

/** Twenty's all-in-one development image, with its seeded workspace. */
async function listTwenty(): Promise<unknown> {
  const source = await (await fetch(TWENTY_DEV_KEY_SOURCE)).text();
  const key = /value: (eyJ[\w-]+\.[\w-]+\.[\w-]+)/.exec(source)?.[1];
  if (!key) throw new Error(`no development API key in ${TWENTY_DEV_KEY_SOURCE}`);
  const port = String(freePort());
  const url = `http://127.0.0.1:${port}`;
  const container = (
    await run(
      ["docker", "run", "--detach", "--rm", "--pull=always"].concat(
        ["--publish", `127.0.0.1:${port}:${port}`],
        ["--env", `NODE_PORT=${port}`, "--env", `SERVER_URL=${url}`, TWENTY_IMAGE],
      ),
      {},
    )
  ).trim();
  try {
    return await listOverHttp(
      `${url}/mcp`,
      { Authorization: `Bearer ${key}` },
      TWENTY_START_TIMEOUT_MS,
    );
  } finally {
    await run(["docker", "rm", "--force", container], {});
  }
}

function freePort(): number {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const { port } = server;
  void server.stop(true);
  return port!;
}

/** `tools/list` in one request, retried until the server is up: neither one keeps a session. */
async function listOverHttp(
  url: string,
  headers: Record<string, string>,
  startTimeoutMs: number,
): Promise<unknown> {
  const deadline = Date.now() + startTimeoutMs;
  for (;;) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) throw new Error(`${url} answered ${res.status}`);
      // One JSON message, bare or as the single event of a stream.
      const text = (await res.text()).replace(/^event: message\ndata: /, "");
      const body = JSON.parse(text) as { result?: { tools?: { name?: unknown }[] } };
      return body.result?.tools?.map((tool) => tool.name);
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await Bun.sleep(2_000);
    }
  }
}

async function main(argv: string[]): Promise<number> {
  const flag = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i === -1 ? undefined : argv[i + 1];
  };
  const out = flag("--out");
  if (!out) {
    console.error("usage: list-published-servers.ts --out <dir> [--pkg <substr>]");
    return 2;
  }
  const selected = Object.entries(SERVERS).filter(([id]) => id.includes(flag("--pkg") ?? ""));
  const listed = await Promise.all(
    selected.map(async ([packageId, list]) => {
      const dir = await mkdtemp(join(tmpdir(), "appstrate-published-server-"));
      try {
        const names = readToolNames(await list(dir));
        await writeSnapshot(
          out,
          packageId,
          names.map((name) => ({ name })),
        );
        console.log(`✓ ${packageId}: ${names.length} tools`);
        return true;
      } catch (err) {
        console.error(`✗ ${packageId}: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }),
  );
  return listed.every(Boolean) ? 0 : 1;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
