// SPDX-License-Identifier: Apache-2.0

/**
 * The `@appstrate/sandbox` MCP server: its tools are the Pi SDK's, announced as the SDK announces
 * them, and a path argument never leaves the workspace (`..`, absolute paths, `~`, symlinks).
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

const SOURCES = join(import.meta.dir, "..", "system-packages");
const packageDir = (await readdir(SOURCES))
  .filter((d) => d.startsWith("integration-sandbox-"))
  .sort()
  .at(-1);
if (!packageDir) throw new Error("no integration-sandbox-* source directory found");

const SERVER = join(SOURCES, packageDir, "server/index.ts");
const { createLineSplitter, createSandbox, createServer, SANDBOX_TOOL_NAMES } = await import(
  SERVER
);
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

  it("announces the SDK's seven tools, with its descriptions and parameter schemas", async () => {
    const response = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = (response as { result: { tools: { name: string }[] } }).result.tools;
    expect(tools.map((tool) => tool.name)).toEqual([...SANDBOX_TOOL_NAMES]);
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

  it("is what the manifest declares, tool for tool", async () => {
    const response = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = (response as { result: { tools: { name: string; description: string }[] } })
      .result.tools;
    expect(manifest.source.server.tools).toEqual(
      tools.map(({ name, description }) => ({ name, description })),
    );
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
