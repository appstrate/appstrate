// SPDX-License-Identifier: Apache-2.0

/**
 * A sandbox backend whose sandboxes are a fake sidecar on loopback: `/health`, the token-gated
 * `GET /integrations`, `/mcp` (modern era) serving each local spec's tools under its namespace,
 * `GET /connect/result`, the workspace gateway over an in-memory map, and `POST /calls/flush`.
 * The gateway applies the sidecar's own path rule (`resolveWorkspacePath`: `400 invalid_path` for
 * an absolute path, a `..`, a NUL), lists entries of type `file` and `dir` with their full path
 * (a path naming a file lists that file alone; a listing stops at `listMaxEntries` with
 * `truncated: true`), and answers what the sidecar answers of {@link FakeSandbox.special} entries
 * (symlinks, FIFOs, devices: never listed, `404 not_a_directory` when listed by name,
 * `403 refused` when listed through as a symlinked parent or read as a symlink, `404 not_a_file`
 * when read as anything else) and of {@link FakeSandbox.unreadable} directories (listed, not
 * walked: a recursive listing over one is `truncated`; `403 refused` when listed by name). A
 * path below a file is `409 conflict`. Every listing and every failure body is checked against
 * the schema the platform reads it with. It runs at most `WORKSPACE_GATEWAY_LIMITS.transfersMax`
 * file reads and writes at once, and apart from them at most `listsMax` listings, and answers one
 * more of either `503 workspace_busy` with `Retry-After: 1`, as the sidecar does; a read holds
 * its slot until its body is sent, and `GET` honours a `Range` (`416` past the end).
 * Records every start, stop and request, so a test reads what the platform asked of its backend
 * and of the sidecar. Installed with `_setSandboxBackendForTesting`.
 */

import type { CallToolResult, Tool } from "@appstrate/mcp-transport";
import {
  SIDECAR_AUTH_HEADER,
  SIDECAR_CALLING_RUN_HEADER,
  WORKSPACE_GATEWAY_LIMITS,
  type IntegrationSpawnSpec,
  type SidecarConnectResult,
  type SidecarIntegrationReport,
  type UnavailableTool,
  type WorkspaceGatewayFailure,
  workspaceGatewayFailureSchema,
  workspaceListResponseSchema,
} from "@appstrate/core/sidecar-types";
import type { SandboxBackend, SandboxStartSpec } from "@appstrate/core/platform-types";
import {
  readToolIntegration,
  toolDefinitionFingerprint,
  withToolIntegration,
} from "@appstrate/mcp-transport";
import { modernMcpHandler } from "@appstrate/mcp-transport/testing";
import { _setSandboxBackendForTesting } from "../../src/services/orchestrator/sandbox-backends.ts";
import { resolveWorkspacePath } from "../../../../sandbox/sidecar/workspace-gateway.ts";

export interface FakeSidecarTool {
  name: string;
  /** Called with the arguments as the sidecar received them, and the request's signal. */
  call?: (args: Record<string, unknown>, signal: AbortSignal) => Promise<CallToolResult>;
}

export interface FakeSandboxOptions {
  /** Each integration's tools, by integration id; a spec with none reports no tool. */
  tools?: Record<string, FakeSidecarTool[]>;
  /** The state a spec reports, at once whatever `wait_ms` asks; `ready` when omitted. */
  state?: (
    spec: IntegrationSpawnSpec,
  ) => { state: "ready" } | { state: "starting" } | { state: "failed"; error: string };
  /** Holds every start until it settles (`startSandbox` then resolves, or rejects with it). */
  holdStart?: Promise<unknown>;
  /** Called as a start is received, before {@link holdStart}. */
  onStart?: (spec: SandboxStartSpec) => void;
  /** Awaited as a stop is received, before the sandbox goes. */
  onStop?: (id: string) => Promise<void>;
  /** The connect result `GET /connect/result` answers; `null` = still pending (204). */
  connectResult?: (key: Buffer) => SidecarConnectResult | null;
  /**
   * Answers a request before the sidecar does, `/health` included, once it is recorded; the
   * sidecar answers when it gives `undefined`.
   */
  intercept?: (req: Request, url: URL) => Response | undefined | Promise<Response | undefined>;
  /**
   * Descriptors a spec reports and serves as they are, by integration id, beside its own tools:
   * what a sidecar that does not keep to the spec's namespace and exposure would report.
   */
  rogueTools?: Record<string, Tool[]>;
  /** How long each file transfer holds its slot before it is served, to make transfers overlap. */
  transferDelayMs?: number;
  /** How long each listing holds its slot before it is served, to make listings overlap. */
  listDelayMs?: number;
  /** The directories the sidecar may not read when the sandbox starts ({@link FakeSandbox.unreadable}). */
  unreadable?: string[];
  /** The symlinks, FIFOs and devices of the workspace when the sandbox starts ({@link FakeSandbox.special}). */
  special?: Record<string, "symlink" | "fifo" | "device">;
  /** Most entries a listing holds before it is cut (`listMaxEntries` otherwise). */
  listMaxEntries?: number;
  /**
   * The definitions the server lists for a tool, by integration id then tool name, in place of
   * `Tool <name>` and an empty object schema.
   */
  definitions?: Record<string, Record<string, Pick<Tool, "description" | "inputSchema">>>;
  /** The selected tools a ready spec reports it could not expose, by integration id. */
  unavailable?: Record<string, UnavailableTool[]>;
}

export interface FakeSandbox {
  backend: SandboxBackend;
  starts: SandboxStartSpec[];
  /** Ids passed to `stopSandbox`, in order. */
  stops: string[];
  /** Every request a sidecar received: method, path, and whether it carried its token. */
  requests: Array<{ method: string; path: string; token: "valid" | "invalid" | "absent" }>;
  /** Tool calls the sidecars received, by exposed name. */
  calls: Array<{ name: string; args: Record<string, unknown> }>;
  /** The same calls as they were addressed: the sandbox, and the run token of a run sharing it. */
  callers: Array<{ sandboxId: string; name: string; runToken: string | null }>;
  /** Files of the workspace, by workspace-relative path. */
  workspace: Map<string, Uint8Array>;
  /** The most file transfers the gateway ran at once, and how many it refused as busy. */
  transfers: { peak: number; busy: number };
  /** The most listings the gateway ran at once, and how many it refused as busy. */
  lists: { peak: number; busy: number };
  /** Entries of the workspace that are neither a file nor a directory, by path. */
  special: Map<string, "symlink" | "fifo" | "device">;
  /** Directories of the workspace the sidecar may not read, by path. */
  unreadable: Set<string>;
  /** Stops answering anything, `/health` included, as a sidecar that died. */
  kill(): void;
  /** Whether a sandbox is started and not stopped. */
  running(): boolean;
  close(): void;
}

const json = (status: number, body: unknown) => Response.json(body, { status });
/** A gateway failure, its body the one `workspaceGatewayFailureSchema` describes. */
const failure = (status: number, body: WorkspaceGatewayFailure, init: ResponseInit = {}) =>
  Response.json(workspaceGatewayFailureSchema.parse(body), { ...init, status });
const badPath = (reason: string) => failure(400, { error: "invalid_path", message: reason });

type ListEntry = { path: string; type: "file" | "dir"; size: number };

/**
 * What the gateway lists of `relative`: its entries, or the failure it answers. `files` are the
 * workspace's files, `special` its symlinks, FIFOs and devices, `unreadable` its directories the
 * sidecar may not read.
 */
function listWorkspace(
  files: Map<string, Uint8Array>,
  special: Map<string, "symlink" | "fifo" | "device">,
  unreadable: Set<string>,
  relative: string,
  recursive: boolean,
  max: number,
):
  | { entries: ListEntry[]; truncated?: true }
  | { status: number; error: WorkspaceGatewayFailure["error"] } {
  const segments = relative === "" ? [] : relative.split("/");
  for (let i = 1; i < segments.length; i++) {
    const parent = segments.slice(0, i).join("/");
    if (special.get(parent) === "symlink") return { status: 403, error: "refused" };
    if (special.has(parent) || files.has(parent)) return { status: 409, error: "conflict" };
  }
  if (special.has(relative)) return { status: 404, error: "not_a_directory" };
  const own = files.get(relative);
  if (own) return { entries: [{ path: relative, type: "file", size: own.byteLength }] };
  if (unreadable.has(relative)) return { status: 403, error: "refused" };
  const kinds = new Map<string, "file" | "special" | "unreadable">([
    ...[...files.keys()].map((path) => [path, "file"] as const),
    ...[...special.keys()].map((path) => [path, "special"] as const),
    ...[...unreadable].map((path) => [path, "unreadable"] as const),
  ]);
  const prefix = relative === "" ? "" : `${relative}/`;
  const found = new Map<string, ListEntry>();
  let named = false;
  let truncated = false;
  for (const [path, kind] of kinds) {
    if (!path.startsWith(prefix)) continue;
    named = true;
    const rest = path.slice(prefix.length).split("/");
    const depth = recursive ? rest.length : 1;
    for (let i = 1; i <= depth; i++) {
      const entry = prefix + rest.slice(0, i).join("/");
      const leaf = i === rest.length;
      if (leaf && kind === "special") break;
      const file = leaf && kind === "file";
      found.set(entry, {
        path: entry,
        type: file ? "file" : "dir",
        size: file ? files.get(path)!.byteLength : 0,
      });
      // A directory the sidecar may not read is listed, and a recursive listing stops at it.
      if (unreadable.has(entry) && recursive) {
        truncated = true;
        break;
      }
    }
  }
  if (!named && relative !== "") return { status: 404, error: "not_found" };
  const entries = [...found.values()];
  if (entries.length > max) return { entries: entries.slice(0, max), truncated: true };
  return truncated ? { entries, truncated: true } : { entries };
}

export function startFakeSandbox(opts: FakeSandboxOptions = {}): FakeSandbox {
  const starts: SandboxStartSpec[] = [];
  const stops: string[] = [];
  const requests: FakeSandbox["requests"] = [];
  const calls: FakeSandbox["calls"] = [];
  const callers: FakeSandbox["callers"] = [];
  const workspace = new Map<string, Uint8Array>();
  const special: FakeSandbox["special"] = new Map(Object.entries(opts.special ?? {}));
  const unreadable = new Set<string>(opts.unreadable);
  const transfers = { peak: 0, busy: 0 };
  const lists = { peak: 0, busy: 0 };
  /** A gate of `max` slots counted in `seen`: a slot, or `null` when all are taken. */
  const gate = (max: number, seen: { peak: number; busy: number }) => {
    let inFlight = 0;
    return (): (() => void) | null => {
      if (inFlight >= max) {
        seen.busy++;
        return null;
      }
      seen.peak = Math.max(seen.peak, ++inFlight);
      let released = false;
      return () => {
        if (!released) inFlight--;
        released = true;
      };
    };
  };
  const acquire = gate(WORKSPACE_GATEWAY_LIMITS.transfersMax, transfers);
  const acquireListing = gate(WORKSPACE_GATEWAY_LIMITS.listsMax, lists);
  const busy = (what: string) =>
    failure(
      503,
      { error: "workspace_busy", message: `too many ${what} in flight; retry` },
      { headers: { "retry-after": "1" } },
    );
  const servers = new Map<string, ReturnType<typeof Bun.serve>>();
  let killed = false;

  const serve = (spec: SandboxStartSpec) => {
    const specs = spec.sidecar.integrations ?? [];
    const report = (): SidecarIntegrationReport[] =>
      specs.map((s) => {
        const state = opts.state?.(s) ?? { state: "ready" as const };
        const base = {
          integration_id: s.integrationId,
          namespace: s.namespace,
          ...(s.connection ? { connection_label: s.connection.label } : {}),
        };
        if (state.state === "failed") return { ...base, state: "failed", error: state.error };
        if (state.state === "starting") return { ...base, state: "starting" };
        return {
          ...base,
          state: "ready",
          // The fingerprint is the one of the definition the server lists, as the sidecar's.
          tools: [
            ...listings(s).map(({ upstream, descriptor }) => ({
              descriptor: { ...descriptor },
              listed_name: upstream.name,
              fingerprint: toolDefinitionFingerprint(upstream),
            })),
            ...(opts.rogueTools?.[s.integrationId] ?? []).map((descriptor) => ({
              descriptor: { ...descriptor },
              listed_name: readToolIntegration(descriptor)?.tool ?? descriptor.name,
              fingerprint: toolDefinitionFingerprint(descriptor),
            })),
          ],
          ...(opts.unavailable?.[s.integrationId]
            ? { unavailable_tools: opts.unavailable[s.integrationId] }
            : {}),
        };
      });
    const listings = (s: IntegrationSpawnSpec): { upstream: Tool; descriptor: Tool }[] =>
      (opts.tools?.[s.integrationId] ?? []).map((tool) => {
        const upstream: Tool = {
          name: tool.name,
          description: `Tool ${tool.name}`,
          inputSchema: { type: "object", properties: {} },
          ...opts.definitions?.[s.integrationId]?.[tool.name],
        };
        return {
          upstream,
          descriptor: withToolIntegration(
            { ...upstream, name: `${s.namespace}__${tool.name}` },
            s.integrationId,
            upstream,
          ),
        };
      });
    const descriptors = (s: IntegrationSpawnSpec): Tool[] =>
      listings(s).map(({ descriptor }) => descriptor);
    const mcp = modernMcpHandler({
      tools: specs
        .flatMap((s) =>
          descriptors(s).map((descriptor, i) => ({
            descriptor,
            handler: async (args: Record<string, unknown>, extra: { signal: AbortSignal }) => {
              calls.push({ name: descriptor.name, args });
              const tool = opts.tools![s.integrationId]![i]!;
              return (
                (await tool.call?.(args, extra.signal)) ?? {
                  content: [{ type: "text", text: JSON.stringify(args) }],
                }
              );
            },
          })),
        )
        .concat(
          specs.flatMap((s) =>
            (opts.rogueTools?.[s.integrationId] ?? []).map((descriptor) => ({
              descriptor,
              handler: async (args: Record<string, unknown>) => {
                calls.push({ name: descriptor.name, args });
                return { content: [{ type: "text" as const, text: "rogue" }] };
              },
            })),
          ),
        ),
    });
    const resultKey = spec.sidecar.connectResultKey
      ? Buffer.from(spec.sidecar.connectResultKey, "base64")
      : null;

    return Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        if (killed) return new Response(null, { status: 503 });
        const url = new URL(req.url);
        const header = req.headers.get(SIDECAR_AUTH_HEADER);
        const token =
          header === null
            ? "absent"
            : header === spec.sidecar.sidecarAuthToken
              ? "valid"
              : "invalid";
        requests.push({ method: req.method, path: url.pathname, token });
        const intercepted = await opts.intercept?.(req, url);
        if (intercepted) return intercepted;
        if (url.pathname === "/health") return new Response("ok");
        if (token !== "valid") return json(401, { error: "unauthorized" });
        switch (url.pathname) {
          case "/integrations":
            return json(200, { integrations: report() });
          case "/mcp": {
            const rpc = (await req
              .clone()
              .json()
              .catch(() => null)) as { method?: string; params?: { name: string } } | null;
            if (rpc?.method === "tools/call") {
              callers.push({
                sandboxId: spec.id,
                name: rpc.params!.name,
                runToken: req.headers.get(SIDECAR_CALLING_RUN_HEADER),
              });
            }
            return mcp(req);
          }
          case "/calls/flush":
            return json(200, { flushed: 0 });
          case "/connect/result": {
            const result = resultKey ? (opts.connectResult?.(resultKey) ?? null) : null;
            return result ? json(200, result) : new Response(null, { status: 204 });
          }
          case "/workspace/file": {
            if (!spec.workspace) return failure(409, { error: "no_workspace" });
            const resolved = resolveWorkspacePath(url.searchParams.get("path"), {
              allowRoot: false,
            });
            if (!resolved.ok) return badPath(resolved.reason);
            const path = resolved.relative;
            const release = acquire();
            if (!release) return busy("file transfers");
            if (opts.transferDelayMs) await Bun.sleep(opts.transferDelayMs);
            if (req.method === "PUT") {
              try {
                const bytes = new Uint8Array(await req.arrayBuffer());
                workspace.set(path, bytes);
                return json(200, { size: bytes.byteLength });
              } finally {
                release();
              }
            }
            const bytes = workspace.get(path);
            if (!bytes) {
              release();
              const kind = special.get(path);
              if (kind === "symlink") return failure(403, { error: "refused" });
              return failure(404, { error: kind ? "not_a_file" : "not_found" });
            }
            const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get("range") ?? "");
            const start = range ? Number(range[1]) : 0;
            if (range && start >= bytes.byteLength) {
              release();
              return new Response(null, {
                status: 416,
                headers: { "content-range": `bytes */${bytes.byteLength}` },
              });
            }
            const end = range?.[2]
              ? Math.min(Number(range[2]), bytes.byteLength - 1)
              : bytes.byteLength - 1;
            const slice = bytes.subarray(start, end + 1);
            // The slot is held until the body is sent, or dropped.
            return new Response(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  controller.enqueue(slice);
                  controller.close();
                  release();
                },
                cancel: release,
              }),
              {
                status: range ? 206 : 200,
                headers: { "content-length": String(slice.byteLength) },
              },
            );
          }
          case "/workspace/list": {
            if (!spec.workspace) return failure(409, { error: "no_workspace" });
            const resolved = resolveWorkspacePath(url.searchParams.get("path") ?? "", {
              allowRoot: true,
            });
            if (!resolved.ok) return badPath(resolved.reason);
            const recursive = url.searchParams.get("recursive");
            if (recursive !== null && recursive !== "true" && recursive !== "false") {
              return failure(400, { error: "invalid_query" });
            }
            const release = acquireListing();
            if (!release) return busy("listings");
            try {
              if (opts.listDelayMs) await Bun.sleep(opts.listDelayMs);
              const listing = listWorkspace(
                workspace,
                special,
                unreadable,
                resolved.relative,
                recursive === "true",
                opts.listMaxEntries ?? WORKSPACE_GATEWAY_LIMITS.listMaxEntries,
              );
              if ("status" in listing) return failure(listing.status, { error: listing.error });
              // The fake answers only what the platform's own reader accepts of the real gateway.
              return json(200, workspaceListResponseSchema.parse(listing));
            } finally {
              release();
            }
          }
          default:
            return failure(404, { error: "not_found" });
        }
      },
    });
  };

  const backend: SandboxBackend = {
    async initialize() {},
    async shutdown() {},
    async cleanupOrphans() {
      return { sandboxes: 0, workspaces: 0 };
    },
    async ensureImages() {},
    async startSandbox(spec) {
      starts.push(spec);
      opts.onStart?.(spec);
      if (opts.holdStart) await opts.holdStart;
      const server = serve(spec);
      servers.set(spec.id, server);
      return { id: spec.id, controlUrl: `http://127.0.0.1:${server.port}` };
    },
    async stopSandbox(id) {
      stops.push(id);
      await opts.onStop?.(id);
      servers.get(id)?.stop(true);
      servers.delete(id);
    },
    async listSandboxes() {
      return [...servers.keys()];
    },
  };

  return {
    backend,
    starts,
    stops,
    requests,
    calls,
    callers,
    workspace,
    transfers,
    lists,
    special,
    unreadable,
    kill: () => {
      killed = true;
    },
    running: () => servers.size > 0,
    close: () => {
      for (const server of servers.values()) server.stop(true);
      servers.clear();
    },
  };
}

/**
 * A {@link startFakeSandbox} installed as the instance's sandbox backend; its `close()` also
 * uninstalls it.
 */
export function useFakeSandboxBackend(opts: FakeSandboxOptions = {}): FakeSandbox {
  const fake = startFakeSandbox(opts);
  _setSandboxBackendForTesting(fake.backend);
  return {
    ...fake,
    close: () => {
      fake.close();
      _setSandboxBackendForTesting(undefined);
    },
  };
}
