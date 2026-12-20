// SPDX-License-Identifier: Apache-2.0

/**
 * The `@appstrate/sandbox` MCP server: its tools are the Pi SDK's, announced as the SDK announces
 * them (`bash` with one more parameter), and a path argument never leaves the workspace (`..`, absolute paths, `~`, symlinks).
 *
 * Lives in `scripts/test/` beside the other system-package server suites (see
 * `github-git-mcp.test.ts` for why not inside the package or the API suite).
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as pi from "@earendil-works/pi-coding-agent";
import { getDeclaredLocalToolDefinitions } from "@appstrate/core/integration";
import { toolDefinitionFingerprint, type Tool } from "@appstrate/mcp-transport";

const SOURCES = join(import.meta.dir, "..", "system-packages");
const packageDir = (await readdir(SOURCES))
  .filter((d) => d.startsWith("integration-sandbox-"))
  .sort()
  .at(-1);
if (!packageDir) throw new Error("no integration-sandbox-* source directory found");

const SERVER = join(SOURCES, packageDir, "server/index.ts");
const {
  createLineSplitter,
  createSandbox,
  createServer,
  MODERN_PROTOCOL_VERSION,
  SANDBOX_TOOL_NAMES,
} = await import(SERVER);
const manifest = JSON.parse(await readFile(join(SOURCES, packageDir, "manifest.json"), "utf8"));

type Result = { isError?: boolean; content: { type: string; text?: string }[] };

let base: string;
let workspace: string;
let scratch: string;
let outside: string;
let server: ReturnType<typeof createServer>;
let nextId = 1;

async function call(name: string, args: Record<string, unknown>): Promise<Result> {
  const response = await server.handle({
    jsonrpc: "2.0",
    id: nextId++,
    method: "tools/call",
    params: { name, arguments: args },
  });
  return (response as { result: Result }).result;
}

function text(result: Result): string {
  return result.content.map((block) => block.text ?? "").join("\n");
}

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "sandbox-mcp-")));
  workspace = join(base, "workspace");
  scratch = join(base, "scratch");
  outside = join(base, "outside");
  await Promise.all([mkdir(workspace), mkdir(scratch), mkdir(outside)]);
  await writeFile(join(outside, "secret.txt"), "outside-secret\n");
  server = createServer(createSandbox(workspace, scratch));
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("tools/list", () => {
  const sdk: Record<
    string,
    (cwd: string) => { name: string; description: string; parameters: unknown }
  > = {
    bash: pi.createBashToolDefinition,
    read: pi.createReadToolDefinition,
    write: pi.createWriteToolDefinition,
    edit: pi.createEditToolDefinition,
    grep: pi.createGrepToolDefinition,
    find: pi.createFindToolDefinition,
    ls: pi.createLsToolDefinition,
  };

  it("announces the SDK's seven tools as the SDK does, `bash` taking an optional description", async () => {
    const response = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = (response as { result: { tools: { name: string }[] } }).result.tools;
    expect(tools.map((tool) => tool.name)).toEqual([...SANDBOX_TOOL_NAMES]);
    const bash = tools.find((tool) => tool.name === "bash") as unknown as {
      inputSchema: { properties: Record<string, unknown>; required: string[] };
    };
    const { description, ...sdkProperties } = bash.inputSchema.properties;
    expect(description).toMatchObject({ type: "string" });
    expect(bash.inputSchema.required).toEqual(["command"]);
    bash.inputSchema = { ...bash.inputSchema, properties: sdkProperties };
    for (const tool of tools) {
      const definition = sdk[tool.name]!(workspace);
      expect(JSON.parse(JSON.stringify(tool))).toEqual(
        JSON.parse(
          JSON.stringify({
            name: definition.name,
            description: definition.description,
            inputSchema: definition.parameters,
          }),
        ),
      );
    }
  });

  // The platform announces the model's tools from the manifest before the sandbox starts, and a
  // listing whose fingerprint differs from the declared one is judged as drift. When this fails,
  // the Pi SDK changed a description or a schema: regenerate the `source.server.tools` entries
  // from `tools/list` (`name`, `description`, `input_schema` = `inputSchema`) and bump the
  // package version (directory name and `version`).
  it("is what the manifest declares, tool for tool, down to the fingerprint", async () => {
    const response = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = (response as { result: { tools: Tool[] } }).result.tools;
    const declared = getDeclaredLocalToolDefinitions(manifest);
    expect(declared).not.toBeNull();
    expect(declared!.map((tool) => tool.name)).toEqual(tools.map((tool) => tool.name));
    for (const [index, tool] of tools.entries()) {
      expect(toolDefinitionFingerprint(declared![index] as Tool)).toBe(
        toolDefinitionFingerprint(tool),
      );
    }
    expect(manifest.default_tools).toEqual([...SANDBOX_TOOL_NAMES]);
  });
});

describe("the tools on the workspace", () => {
  it("writes, edits, reads and lists inside the workspace", async () => {
    expect((await call("write", { path: "notes/a.txt", content: "hello world\n" })).isError).toBe(
      undefined,
    );
    await call("edit", { path: "notes/a.txt", edits: [{ oldText: "world", newText: "sandbox" }] });
    expect(await readFile(join(workspace, "notes/a.txt"), "utf8")).toBe("hello sandbox\n");
    expect(text(await call("read", { path: `${workspace}/notes/a.txt` }))).toContain(
      "hello sandbox",
    );
    expect(text(await call("ls", {}))).toContain("notes/");
  });

  it("runs bash in the workspace", async () => {
    expect(text(await call("bash", { command: "pwd" }))).toContain(workspace);
    expect(
      text(await call("bash", { command: "pwd", description: "Affiche le dossier" })),
    ).toContain(workspace);
  });

  it("flags a command that exits non-zero, its output kept, and no other", async () => {
    const failed = await call("bash", { command: "echo before; exit 3" });
    expect(failed.isError).toBe(true);
    expect(text(failed)).toContain("before");
    expect(text(failed)).toContain("Command exited with code 3");
    expect((await call("bash", { command: "true" })).isError).toBeUndefined();
  });

  it("aborts a running command on notifications/cancelled and answers nothing", async () => {
    const pending = server.handle({
      jsonrpc: "2.0",
      id: "long",
      method: "tools/call",
      params: { name: "bash", arguments: { command: "sleep 30" } },
    });
    await Bun.sleep(200);
    const started = Date.now();
    await server.handle({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: "long" },
    });
    expect(await pending).toBeNull();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("kills the cancelled command's process, not only its answer", async () => {
    // A duration no other process on the machine runs, so `pgrep` sees this command alone.
    const marker = `sleep ${40_000 + Math.floor(Math.random() * 9_999)}`;
    const running = () =>
      Bun.spawnSync(["pgrep", "-f", marker]).stdout.toString().trim().split("\n").filter(Boolean);
    const pending = server.handle({
      jsonrpc: "2.0",
      id: "kill",
      method: "tools/call",
      params: { name: "bash", arguments: { command: marker } },
    });
    for (let i = 0; i < 50 && running().length === 0; i++) await Bun.sleep(50);
    expect(running().length).toBeGreaterThan(0);
    await server.handle({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: "kill" },
    });
    expect(await pending).toBeNull();
    for (let i = 0; i < 50 && running().length > 0; i++) await Bun.sleep(50);
    expect(running()).toEqual([]);
  });

  it("runs no tools/call without an id: nothing could answer or cancel it", async () => {
    const response = await server.handle({
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: "write", arguments: { path: "ghost.txt", content: "x" } },
    });
    expect(response).toBeNull();
    await Bun.sleep(100);
    expect(await Bun.file(join(workspace, "ghost.txt")).exists()).toBe(false);
  });

  it("refuses a call reusing the id of one in flight, and keeps the first cancellable", async () => {
    const first = server.handle({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "bash", arguments: { command: "sleep 30" } },
    });
    await Bun.sleep(200);
    const second = await server.handle({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "bash", arguments: { command: "echo second" } },
    });
    expect((second as { error: { code: number } }).error.code).toBe(-32600);
    const started = Date.now();
    await server.handle({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 7 },
    });
    expect(await first).toBeNull();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("answers an unknown tool with an invalid-params error", async () => {
    const response = await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "rm", arguments: {} },
    });
    expect((response as { error: { code: number } }).error.code).toBe(-32602);
  });
});

describe("protocol eras", () => {
  const modern = { "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION };

  it("answers server/discover with 2026-07-28 and the tools capability", async () => {
    const response = await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "server/discover",
      params: { _meta: modern },
    });
    expect(response.result).toMatchObject({
      resultType: "complete",
      supportedVersions: [MODERN_PROTOCOL_VERSION],
      capabilities: { tools: {} },
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "appstrate-sandbox" } },
    });
  });

  it("answers a 2026-07-28 request as complete, with its server named and tools/list cache fields", async () => {
    const list = await server.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: { _meta: modern },
    });
    expect(list.result).toMatchObject({ resultType: "complete", ttlMs: 0, cacheScope: "private" });
    expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual([...SANDBOX_TOOL_NAMES]);
    const called = await server.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { _meta: modern, name: "bash", arguments: { command: "echo modern" } },
    });
    expect(called.result.resultType).toBe("complete");
    expect(called.result.content[0].text).toBe("modern\n");
  });

  it("answers a 2025 request as before: no 2026 fields", async () => {
    const list = await server.handle({ jsonrpc: "2.0", id: 4, method: "tools/list" });
    expect(Object.keys(list.result)).toEqual(["tools"]);
    const init = await server.handle({
      jsonrpc: "2.0",
      id: 5,
      method: "initialize",
      params: { protocolVersion: "2025-11-25" },
    });
    // An unknown 2025 revision gets the newest one this server knows, never 2026-07-28.
    expect(init.result.protocolVersion).toBe("2025-06-18");
  });

  it("refuses a request claiming a revision it does not speak", async () => {
    const response = await server.handle({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/list",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01" } },
    });
    expect(response.error.code).toBe(-32602);
  });

  it("serves the v2 SDK client over stdio in both negotiation modes, and a cancel kills the command", async () => {
    const from = join(import.meta.dir, "..", "..", "packages", "mcp-transport");
    const { Client } = await import(Bun.resolveSync("@modelcontextprotocol/client", from));
    const { StdioClientTransport } = await import(
      Bun.resolveSync("@modelcontextprotocol/client/stdio", from)
    );
    for (const mode of [{ pin: MODERN_PROTOCOL_VERSION }, "auto"] as const) {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [SERVER],
        env: { PATH: process.env.PATH ?? "", APPSTRATE_WORKSPACE: workspace },
      });
      const client = new Client(
        { name: "sandbox-test", version: "1" },
        {
          versionNegotiation: { mode },
        },
      );
      await client.connect(transport);
      try {
        expect(client.getProtocolEra()).toBe("modern");
        const { tools } = await client.listTools();
        expect(tools.map((t: { name: string }) => t.name)).toEqual([...SANDBOX_TOOL_NAMES]);
        const marker = `sleep ${50_000 + Math.floor(Math.random() * 9_999)}`;
        const running = () =>
          Bun.spawnSync(["pgrep", "-f", marker])
            .stdout.toString()
            .trim()
            .split("\n")
            .filter(Boolean);
        const controller = new AbortController();
        const call = client
          .callTool({ name: "bash", arguments: { command: marker } }, { signal: controller.signal })
          .then(
            () => "answered",
            () => "rejected",
          );
        for (let i = 0; i < 60 && running().length === 0; i++) await Bun.sleep(50);
        expect(running().length).toBeGreaterThan(0);
        controller.abort();
        expect(await call).toBe("rejected");
        for (let i = 0; i < 60 && running().length > 0; i++) await Bun.sleep(50);
        expect(running()).toEqual([]);
      } finally {
        await client.close();
      }
    }
  });
});

describe("confinement of path arguments", () => {
  const refused = (result: Result) => {
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/refused/);
  };

  it("refuses `..`, an absolute path elsewhere and `~` on every file tool", async () => {
    for (const path of [
      "../outside/secret.txt",
      `${outside}/secret.txt`,
      "~/.ssh/id_rsa",
      "@../outside/secret.txt",
    ]) {
      refused(await call("read", { path }));
      refused(await call("write", { path, content: "x" }));
      refused(await call("edit", { path, edits: [{ oldText: "a", newText: "b" }] }));
    }
    for (const path of ["..", outside, "~"]) {
      refused(await call("ls", { path }));
      refused(await call("grep", { pattern: "secret", path }));
      refused(await call("find", { pattern: "*.txt", path }));
    }
    expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe("outside-secret\n");
  });

  it("refuses a symlink that leads out of the workspace", async () => {
    await symlink(join(outside, "secret.txt"), join(workspace, "link.txt"));
    await symlink(outside, join(workspace, "linked-dir"));
    refused(await call("read", { path: "link.txt" }));
    refused(await call("write", { path: "link.txt", content: "x" }));
    refused(await call("write", { path: "linked-dir/new.txt", content: "x" }));
    refused(await call("ls", { path: "linked-dir" }));
    refused(await call("grep", { pattern: "secret", path: "linked-dir" }));
    expect(await readdir(outside)).toEqual(["secret.txt"]);
  });

  it("refuses writing through a dangling symlink, which would create its target", async () => {
    await symlink(join(outside, "created.txt"), join(workspace, "dangling.txt"));
    refused(await call("write", { path: "dangling.txt", content: "x" }));
    expect(await readdir(outside)).toEqual(["secret.txt"]);
  });

  it("follows a symlink that stays inside the workspace", async () => {
    await writeFile(join(workspace, "real.txt"), "inside\n");
    await symlink(join(workspace, "real.txt"), join(workspace, "alias.txt"));
    expect(text(await call("read", { path: "alias.txt" }))).toContain("inside");
  });

  it("reads the scratch directory but never writes to it", async () => {
    await writeFile(join(scratch, "full-output.log"), "full output\n");
    expect(text(await call("read", { path: join(scratch, "full-output.log") }))).toContain(
      "full output",
    );
    refused(await call("write", { path: join(scratch, "x.txt"), content: "x" }));
  });

  it("reads only the exact file name, never a look-alike", async () => {
    await symlink(join(outside, "secret.txt"), join(workspace, "a’b.txt"));
    const result = await call("read", { path: "a'b.txt" });
    expect(result.isError).toBe(true);
    expect(text(result)).not.toContain("outside-secret");
  });
});

describe("the stdio transport", () => {
  it("splits on the newline byte and decodes whole lines, a character cut between chunks included", () => {
    const lines: string[] = [];
    const split = createLineSplitter(
      (line: string) => lines.push(line),
      () => {},
    );
    const bytes = new TextEncoder().encode("€𝄞\nnext\n");
    for (const at of [1, 2, 4, 5, 7]) {
      lines.length = 0;
      split(bytes.subarray(0, at));
      split(bytes.subarray(at));
      expect(lines).toEqual(["€𝄞", "next"]);
    }
  });

  it("drops a line over the bound without keeping its bytes, then reads the next", () => {
    const lines: string[] = [];
    let oversize = 0;
    const split = createLineSplitter(
      (line: string) => lines.push(line),
      () => oversize++,
      8,
    );
    const encode = (t: string) => new TextEncoder().encode(t);
    split(encode("0123456"));
    split(encode("789abcdef"));
    split(encode("ghij\nok\n"));
    expect(lines).toEqual(["ok"]);
    expect(oversize).toBe(1);
  });

  it("writes multi-byte text spanning many stdin chunks intact, through the spawned server", async () => {
    const content = "€𝄞é".repeat(150_000);
    const child = Bun.spawn([process.execPath, SERVER], {
      env: { PATH: process.env.PATH ?? "", APPSTRATE_WORKSPACE: workspace },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const request = {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "write", arguments: { path: "utf8.txt", content } },
      };
      child.stdin.write(JSON.stringify(request) + "\n");
      await child.stdin.flush();
      const reader = child.stdout.getReader();
      let out = "";
      while (!out.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) break;
        out += new TextDecoder().decode(value);
      }
      const response = JSON.parse(out.split("\n")[0]!);
      expect(response.id).toBe(1);
      expect(response.result.isError).toBeUndefined();
      expect(await readFile(join(workspace, "utf8.txt"), "utf8")).toBe(content);
    } finally {
      child.kill();
      await child.exited;
    }
  });
});
