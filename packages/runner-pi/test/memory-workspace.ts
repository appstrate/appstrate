// SPDX-License-Identifier: Apache-2.0

/**
 * A {@link WorkspacePort} over a plain map of files, standing in for a sandbox
 * reached through the workspace gateway. Directories are implied by the file
 * paths; `reads` records every path read, so a test can tell a file was never
 * touched, and `calls` every port call with whether it carried a signal.
 */

import type { WorkspaceEntry, WorkspacePort } from "../src/workspace-port.ts";

export interface MemoryWorkspace extends WorkspacePort {
  files: Map<string, Uint8Array>;
  reads: string[];
  calls: Array<{ op: "read" | "write" | "list" | "stat"; path: string; signal: boolean }>;
  text(path: string): string | undefined;
}

export function memoryWorkspace(
  initial: Record<string, string | Uint8Array> = {},
  o: {
    /** Entries a listing returns before it says it was truncated, as the gateway's bound does. */
    listMaxEntries?: number;
    /** Serve `stat`, as a port that can ask for one path does. */
    stat?: boolean;
  } = {},
): MemoryWorkspace {
  const files = new Map<string, Uint8Array>();
  for (const [path, body] of Object.entries(initial)) {
    files.set(path, typeof body === "string" ? new TextEncoder().encode(body) : body);
  }
  const reads: string[] = [];
  const calls: MemoryWorkspace["calls"] = [];
  const clean = (path: string) => path.replace(/^\.\//, "").replace(/\/$/, "");
  const port: MemoryWorkspace = {
    files,
    reads,
    calls,
    text: (path) => {
      const bytes = files.get(path);
      return bytes ? new TextDecoder().decode(bytes) : undefined;
    },
    async read(path, ro) {
      calls.push({ op: "read", path, signal: ro?.signal !== undefined });
      ro?.signal?.throwIfAborted();
      const bytes = files.get(clean(path));
      if (!bytes) throw new Error(`no file at ${path}`);
      if (ro?.maxBytes !== undefined && bytes.byteLength > ro.maxBytes) {
        throw new Error(`${path} is over ${ro.maxBytes} bytes`);
      }
      reads.push(clean(path));
      const slice = ro?.range
        ? bytes.subarray(ro.range.start, ro.range.end === undefined ? undefined : ro.range.end + 1)
        : bytes;
      return new Blob([slice]).stream();
    },
    async write(path, body, wo) {
      calls.push({ op: "write", path, signal: wo?.signal !== undefined });
      wo?.signal?.throwIfAborted();
      const bytes = body instanceof Uint8Array ? body : await new Response(body).bytes();
      files.set(clean(path), bytes);
      return { size: bytes.byteLength };
    },
    async list(path, lo) {
      calls.push({ op: "list", path, signal: lo?.signal !== undefined });
      lo?.signal?.throwIfAborted();
      const dir = clean(path);
      const prefix = dir === "." || dir === "" ? "" : `${dir}/`;
      const out = new Map<string, WorkspaceEntry>();
      for (const [file, bytes] of files) {
        if (!file.startsWith(prefix)) continue;
        const rest = file.slice(prefix.length).split("/");
        const depth = lo?.recursive ? rest.length : 1;
        for (let i = 1; i <= Math.min(depth, rest.length); i++) {
          const entryPath = prefix + rest.slice(0, i).join("/");
          const isFile = i === rest.length;
          out.set(entryPath, {
            path: entryPath,
            type: isFile ? "file" : "dir",
            size: isFile ? bytes.byteLength : 0,
          });
        }
      }
      const entries = [...out.values()];
      const max = o.listMaxEntries ?? Infinity;
      return entries.length > max
        ? { entries: entries.slice(0, max), truncated: true }
        : { entries, truncated: false };
    },
  };
  if (o.stat) {
    port.stat = async (path, so) => {
      calls.push({ op: "stat", path, signal: so?.signal !== undefined });
      const target = clean(path);
      const bytes = files.get(target);
      if (bytes) return { path: target, type: "file", size: bytes.byteLength };
      const isDir = [...files.keys()].some((f) => f.startsWith(`${target}/`));
      return isDir ? { path: target, type: "dir", size: 0 } : null;
    };
  }
  return port;
}
