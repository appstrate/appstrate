// SPDX-License-Identifier: Apache-2.0

/**
 * Sandbox — the agent's terminal and file tools (`bash`, `read`, `write`, `edit`, `grep`, `find`,
 * `ls`) served over MCP on stdio, on the run's workspace. Bun.
 *
 * The tools ARE the Pi SDK's (`@earendil-works/pi-coding-agent`): this file builds them with the
 * workspace as their working directory and relays their results; it re-implements none of them.
 * `bash` alone takes one more parameter, `description`, which the run's transcript shows.
 * The SDK comes from the runner image (`runtime: "pi"`), which carries it; the server starts with
 * `bun --no-install`, so nothing is fetched at run time.
 *
 * Workspace contract:
 *
 *   - The sidecar mounts the run's workspace and names it in `APPSTRATE_WORKSPACE`
 *     (`_meta["dev.appstrate/workspace"]`). The server refuses to start without it.
 *   - A path argument of a file tool must name a location inside the workspace once every symlink
 *     on the way is resolved: `..`, an absolute path elsewhere, `~`, or a symlink leading out are
 *     refused before the tool runs. `read`, `grep`, `find` and `ls` may also reach the server's
 *     scratch directory, where `bash` saves the full output of a truncated command.
 *   - `bash` runs in the workspace with the runner's environment; what it can reach is the runner's
 *     isolation, not this file's.
 *
 * Nothing listens on the network: the only channel is stdin/stdout. The server holds no secret:
 * the integration declares no auth, so nothing is delivered to it. The runner's outbound traffic
 * goes through the forward proxy the sidecar gives it (`_meta["dev.appstrate/runner"].network`).
 *
 * Both protocol eras: the 2025 revisions after an `initialize` handshake, and 2026-07-28, whose
 * requests name their revision in `_meta` (`server/discover` answers a negotiating client). A
 * cancelled call (`notifications/cancelled`, both eras) kills the command it runs.
 *
 * Why hand-rolled JSON-RPC (not `@modelcontextprotocol/sdk`): the runner image carries the Pi SDK
 * and nothing else, and the surface is five methods plus cancellation.
 */

import { lstat, mkdtemp, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";

// ───────────────────────────── confinement ─────────────────────────────

/** Unicode spaces the Pi tools turn into a plain space before resolving a path. */
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * The absolute path a Pi file tool resolves `input` to from `cwd`: unicode spaces normalised, a
 * leading `@` dropped, `~` expanded, a `file://` URL decoded, then resolved. Mirrors the SDK so
 * the check below judges the very path the tool opens.
 */
export function resolveLikePiTools(input: string, cwd: string): string {
  let path = input.replace(UNICODE_SPACES, " ");
  if (path.startsWith("@")) path = path.slice(1);
  if (path === "~") path = homedir();
  else if (path.startsWith("~/")) path = join(homedir(), path.slice(2));
  else if (/^file:\/\//.test(path)) path = fileURLToPath(path);
  return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
}

function within(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * Throw unless `absolutePath` stays inside one of `roots` (real paths) once its symlinks are
 * resolved. The deepest existing ancestor is resolved; what lies below it does not exist yet, and
 * `resolve` already removed every `..` from it. A dangling symlink is refused: writing through it
 * would create its target, wherever that is.
 */
export async function assertConfined(
  roots: readonly string[],
  absolutePath: string,
): Promise<void> {
  let existing = absolutePath;
  for (;;) {
    try {
      await lstat(existing);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      const parent = dirname(existing);
      if (parent === existing) break;
      existing = parent;
    }
  }
  let real: string;
  try {
    real = await realpath(existing);
  } catch {
    throw new Error(`Path ${absolutePath} is refused: it goes through a dangling symlink`);
  }
  const target = join(real, absolutePath.slice(existing.length));
  if (!roots.some((root) => within(root, target))) {
    throw new Error(`Path ${absolutePath} is refused: it is outside the workspace`);
  }
}

// ───────────────────────────────── tools ─────────────────────────────────

interface ToolResultBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

/** What a Pi tool answers: `bash` flags a command that exited non-zero with `isError`, the others throw. */
interface PiToolResult {
  content: ToolResultBlock[];
  isError?: boolean;
}

interface PiToolDefinition {
  name: string;
  description: string;
  parameters: unknown;
  prepareArguments?: (args: unknown) => unknown;
  execute: (
    toolCallId: string,
    params: never,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ) => Promise<PiToolResult>;
}

/** How a tool's path argument is confined: `write` for the workspace only, `read` for it and the scratch directory. */
type PathAccess = { key: string; access: "read" | "write"; required: boolean };

interface SandboxTool {
  definition: PiToolDefinition;
  path: PathAccess | null;
}

/**
 * What `bash` takes beyond the SDK's parameters: the sentence a run's transcript names the call by.
 * Read from the recorded arguments, never by the tool; optional, so a call without it still runs.
 */
const BASH_DESCRIPTION = {
  type: "string",
  description:
    "What the command does, in 5 to 10 words, in the user's language. Shown to the user beside the command.",
};

/** The SDK's `bash`, its parameters completed by {@link BASH_DESCRIPTION}. */
function describedBash(workspace: string): unknown {
  const definition = createBashToolDefinition(workspace, { exposeSessionEnvironment: false });
  const { parameters } = definition;
  return {
    ...definition,
    parameters: {
      ...parameters,
      properties: { ...parameters.properties, description: BASH_DESCRIPTION },
    },
  };
}

/** The tools in the order the manifest declares them. */
export const SANDBOX_TOOL_NAMES = ["bash", "read", "write", "edit", "grep", "find", "ls"] as const;

export interface Sandbox {
  /** `tools/list` entries: the SDK's name, description and parameter schema (`bash`'s completed). */
  list(): { name: string; description: string; inputSchema: unknown }[];
  /** One `tools/call`. Throws on an unknown tool or a refused path; a tool failure throws or is flagged. */
  call(name: string, args: unknown, signal: AbortSignal): Promise<PiToolResult>;
}

/**
 * The seven tools on `workspace`, `scratch` being where `bash` saves full outputs. Both are real
 * paths (`realpath`), so a symlinked mount still contains what lies inside it.
 */
export function createSandbox(workspace: string, scratch: string): Sandbox {
  const tools = new Map<string, SandboxTool>(
    (
      [
        [describedBash(workspace), null],
        [createReadToolDefinition(workspace), { key: "path", access: "read", required: true }],
        [createWriteToolDefinition(workspace), { key: "path", access: "write", required: true }],
        [createEditToolDefinition(workspace), { key: "path", access: "write", required: true }],
        [createGrepToolDefinition(workspace), { key: "path", access: "read", required: false }],
        [createFindToolDefinition(workspace), { key: "path", access: "read", required: false }],
        [createLsToolDefinition(workspace), { key: "path", access: "read", required: false }],
      ] as [unknown, PathAccess | null][]
    ).map(([definition, path]) => {
      const def = definition as PiToolDefinition;
      return [def.name, { definition: def, path }];
    }),
  );
  const roots = { read: [workspace, scratch], write: [workspace] } as const;

  return {
    list: () =>
      SANDBOX_TOOL_NAMES.map((name) => {
        const { definition } = tools.get(name)!;
        return {
          name: definition.name,
          description: definition.description,
          inputSchema: definition.parameters,
        };
      }),

    async call(name, rawArgs, signal) {
      const tool = tools.get(name);
      if (!tool) throw new UnknownToolError(name);
      const prepared = tool.definition.prepareArguments
        ? tool.definition.prepareArguments(rawArgs)
        : rawArgs;
      const args = (prepared ?? {}) as Record<string, unknown>;
      const value = tool.path ? args[tool.path.key] : undefined;
      if (tool.path && (value !== undefined || tool.path.required)) {
        if (typeof value !== "string") throw new Error(`${tool.path.key} must be a string`);
        const absolute = resolveLikePiTools(value, workspace);
        await assertConfined(roots[tool.path.access], absolute);
        // The SDK's `read` tries look-alike file names when the exact one is missing; one of them
        // could be a symlink leading out, so only the exact name is read.
        if (name === "read" && !(await exists(absolute))) {
          throw new Error(`ENOENT: no such file or directory, access '${absolute}'`);
        }
      }
      return tool.definition.execute(`mcp-${crypto.randomUUID()}`, args as never, signal);
    },
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

class UnknownToolError extends Error {
  constructor(name: string) {
    super(`Unknown tool: ${name}`);
  }
}

// ──────────────────────────────── JSON-RPC ────────────────────────────────

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: number | string | null;
  method: string;
  params?: Record<string, unknown>;
}

type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: number | string | null; result: unknown }
  | { jsonrpc: "2.0"; id: number | string | null; error: { code: number; message: string } };

/** The 2025 revisions, negotiated by `initialize`; the first is the answer to an unknown one. */
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

/**
 * The 2026-07-28 revision: no handshake, every request names its revision in `_meta`, and
 * `server/discover` tells a negotiating client this server speaks it. Cancellation is
 * `notifications/cancelled` in both eras.
 */
export const MODERN_PROTOCOL_VERSION = "2026-07-28";
const PROTOCOL_VERSION_META = "io.modelcontextprotocol/protocolVersion";
const SERVER_INFO_META = "io.modelcontextprotocol/serverInfo";
const SERVER_INFO = { name: "appstrate-sandbox", version: "1.0.2" };

/** The 2026-07-28 revision a request claims in its `_meta`, if any. */
function claimedRevision(message: JsonRpcRequest): unknown {
  const meta = message.params?._meta;
  return meta && typeof meta === "object"
    ? (meta as Record<string, unknown>)[PROTOCOL_VERSION_META]
    : undefined;
}

/** MCP content blocks of a Pi tool result: its text and image blocks, nothing else. */
function toMcpContent(blocks: readonly ToolResultBlock[]): ToolResultBlock[] {
  return blocks.flatMap((block): ToolResultBlock[] => {
    if (block.type === "text") return [{ type: "text", text: block.text ?? "" }];
    if (block.type === "image")
      return [{ type: "image", data: block.data, mimeType: block.mimeType }];
    return [];
  });
}

/**
 * The server: `handle` answers one message (`null` for a notification or a cancelled call). Calls
 * run concurrently; `notifications/cancelled` aborts the named call, which kills a running command.
 */
export function createServer(sandbox: Sandbox): {
  handle(message: JsonRpcRequest): Promise<JsonRpcResponse | null>;
} {
  const inFlight = new Map<number | string, AbortController>();

  async function serve(message: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const id = message.id ?? null;
    switch (message.method) {
      case "server/discover":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            supportedVersions: [MODERN_PROTOCOL_VERSION],
            capabilities: { tools: {} },
          },
        };
      case "initialize": {
        const asked = message.params?.protocolVersion;
        const protocolVersion =
          typeof asked === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(asked)
            ? asked
            : SUPPORTED_PROTOCOL_VERSIONS[0];
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        };
      }
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: sandbox.list() } };
      case "notifications/cancelled": {
        const requestId = message.params?.requestId;
        if (typeof requestId === "string" || typeof requestId === "number") {
          inFlight.get(requestId)?.abort();
        }
        return null;
      }
      case "tools/call": {
        // A call without an id is a notification: nothing could carry its result back, and
        // `notifications/cancelled` names a request id, so nothing could stop it either. A
        // command nobody sees or can stop is not run.
        if (id === null) {
          process.stderr.write("[sandbox-mcp] ignoring a tools/call without an id\n");
          return null;
        }
        if (inFlight.has(id)) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32600, message: `Request id ${String(id)} is already in flight` },
          };
        }
        const name = message.params?.name;
        if (typeof name !== "string") {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "name must be a string" },
          };
        }
        const controller = new AbortController();
        inFlight.set(id, controller);
        try {
          const result = await sandbox.call(
            name,
            message.params?.arguments ?? {},
            controller.signal,
          );
          if (controller.signal.aborted) return null;
          return {
            jsonrpc: "2.0",
            id,
            result: {
              ...(result.isError ? { isError: true } : {}),
              content: toMcpContent(result.content),
            },
          };
        } catch (err) {
          if (controller.signal.aborted) return null;
          if (err instanceof UnknownToolError) {
            return { jsonrpc: "2.0", id, error: { code: -32602, message: err.message } };
          }
          const text = err instanceof Error ? err.message : String(err);
          return {
            jsonrpc: "2.0",
            id,
            result: { isError: true, content: [{ type: "text", text }] },
          };
        } finally {
          inFlight.delete(id);
        }
      }
      default:
        if (id === null) return null;
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${message.method}` },
        };
    }
  }

  /**
   * A 2026-07-28 result states that it is complete (`resultType`) and names its server in `_meta`,
   * and a `tools/list` says how long a client may keep it (not at all: `ttlMs: 0`, private to this
   * client); a 2025 one is answered as it was.
   */
  const answer = (
    message: JsonRpcRequest,
    response: JsonRpcResponse | null,
  ): JsonRpcResponse | null => {
    if (!response || !("result" in response) || claimedRevision(message) === undefined) {
      return response;
    }
    const result = response.result as Record<string, unknown>;
    return {
      ...response,
      result: {
        resultType: "complete",
        ...result,
        ...(message.method === "tools/list" ? { ttlMs: 0, cacheScope: "private" } : {}),
        _meta: { [SERVER_INFO_META]: SERVER_INFO },
      },
    };
  };

  return {
    async handle(message) {
      const revision = claimedRevision(message);
      if (revision !== undefined && revision !== MODERN_PROTOCOL_VERSION) {
        if (message.id === undefined || message.id === null) return null;
        return {
          jsonrpc: "2.0",
          id: message.id,
          error: {
            code: -32602,
            message: `Unsupported protocol version: ${String(revision)} (supported: ${MODERN_PROTOCOL_VERSION})`,
          },
        };
      }
      return answer(message, await serve(message));
    },
  };
}

/**
 * The longest JSON-RPC line read, in bytes. A `tools/call` reaches this server inside one MCP
 * envelope of the run's sidecar, whose size is capped by `SIDECAR_MAX_MCP_ENVELOPE_BYTES` (16 MiB by
 * default, at most `ABSOLUTE_BODY_CEILING`, 100 MiB: `sandbox/sidecar/helpers.ts`), so no
 * legitimate `write` is longer than that ceiling.
 */
export const MAX_LINE_BYTES = 100 * 1024 * 1024;

/**
 * Splits a byte stream into lines on `\n` (0x0A, never inside a multi-byte UTF-8 character) and
 * decodes each whole line, so a character split across two chunks arrives intact. A line longer
 * than `maxBytes` is dropped, `onOversize` called once for it, and its bytes are not kept.
 */
export function createLineSplitter(
  onLine: (line: string) => void,
  onOversize: () => void,
  maxBytes = MAX_LINE_BYTES,
): (chunk: Uint8Array) => void {
  const decoder = new TextDecoder();
  let parts: Uint8Array[] = [];
  let size = 0;
  let dropping = false;
  return (chunk) => {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline === -1 ? chunk.length : newline;
      if (!dropping) {
        if (size + (end - start) > maxBytes) {
          dropping = true;
          parts = [];
          size = 0;
          onOversize();
        } else if (end > start) {
          parts.push(chunk.subarray(start, end));
          size += end - start;
        }
      }
      if (newline === -1) {
        // Keep what this chunk lent us: the caller may reuse its buffer.
        if (parts.length > 0 && parts[parts.length - 1]!.buffer === chunk.buffer) {
          parts[parts.length - 1] = parts[parts.length - 1]!.slice();
        }
        return;
      }
      if (!dropping) {
        const line = new Uint8Array(size);
        let offset = 0;
        for (const part of parts) {
          line.set(part, offset);
          offset += part.length;
        }
        onLine(decoder.decode(line));
      }
      parts = [];
      size = 0;
      dropping = false;
      start = newline + 1;
    }
  };
}

async function main(): Promise<void> {
  const mount = process.env.APPSTRATE_WORKSPACE;
  if (!mount) {
    throw new Error(
      "APPSTRATE_WORKSPACE is not set: this server serves the run's workspace and needs it mounted",
    );
  }
  const workspace = await realpath(mount);
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "appstrate-sandbox-")));
  // `bash` saves a truncated command's full output under the temporary directory.
  process.env.TMPDIR = scratch;
  const server = createServer(createSandbox(workspace, scratch));

  const split = createLineSplitter(
    (raw) => {
      const line = raw.trim();
      if (!line) return;
      let message: JsonRpcRequest;
      try {
        message = JSON.parse(line) as JsonRpcRequest;
      } catch {
        process.stderr.write(`[sandbox-mcp] dropping a malformed line\n`);
        return;
      }
      void server.handle(message).then(
        (response) => {
          if (response) process.stdout.write(JSON.stringify(response) + "\n");
        },
        (err: unknown) => {
          process.stderr.write(
            `[sandbox-mcp] ${err instanceof Error ? err.message : String(err)}\n`,
          );
        },
      );
    },
    () => process.stderr.write(`[sandbox-mcp] dropping a line over ${MAX_LINE_BYTES} bytes\n`),
  );
  for await (const chunk of process.stdin as AsyncIterable<Uint8Array>) split(chunk);
}

if ((import.meta as unknown as { main?: boolean }).main === true) {
  main().catch((err) => {
    process.stderr.write(
      `fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
    );
    process.exit(1);
  });
}
