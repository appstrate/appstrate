// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests for the `api_upload` engine (`createApiUploadEngine`,
 * `@appstrate/afps-runtime/resolvers/upload`) composed with this package's
 * `apiUploadCallThrough`, as the run loop's `api_upload` composes it: the
 * workspace read through `localFileReader` or a {@link WorkspacePort}, each
 * chunk an MCP `api_call`.
 *
 * Test shape: an in-process
 * MCP pair where the server-side handler stands in for the sidecar's
 * `api_call` implementation. Each test wires a per-protocol
 * mock upstream simulator into that handler so we can verify
 * end-to-end: file → chunked dispatch → upstream confirms → result.
 *
 * For every adapter we cover:
 *   - Happy path: a 12 MB synthetic file uploaded against a stub
 *     server, byte-for-byte equivalence at the upstream's "received"
 *     buffer, SHA-256 stability.
 *   - Cancellation: an aborted signal mid-upload triggers
 *     adapter.abort() and surfaces a structured failure.
 *   - Upstream protocol-level error: a non-success status surfaces
 *     in the result with the right status code.
 */

import { describe, it, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { wrapClient, type AppstrateToolDefinition } from "@appstrate/mcp-transport";
import { createInProcessPair } from "@appstrate/mcp-transport/testing";
import {
  createApiUploadEngine,
  localFileReader,
  type ApiUploadRequest,
  type UploadProtocol,
} from "@appstrate/afps-runtime/resolvers/upload";
import { apiUploadCallThrough, type WorkspacePort, portFileReader } from "../src/index.ts";
import { memoryWorkspace } from "./memory-workspace.ts";

/**
 * The per-integration `{ns}__api_call` MCP tool name the resolver
 * dispatches each chunk through. In the integration-era port the
 * resolver's `apiCallToolName` field carries this tool name (the integration
 * is implied by the tool name). The in-process mock registers a tool under
 * this exact name.
 */
const API_CALL_TOOL = "x__api_call";

type McpClient = Awaited<ReturnType<typeof makePair>>["mcp"];

/** The engine as the run loop composes it, over the workspace the call names. */
function uploadVia(mcp: McpClient, port?: WorkspacePort) {
  const callApi = apiUploadCallThrough((name, args, signal) =>
    mcp.callTool({ name, arguments: args }, { signal }),
  );
  return {
    executeUpload: (req: ApiUploadRequest, ctx: { workspace: string; signal: AbortSignal }) =>
      createApiUploadEngine({
        files: port ? portFileReader(port) : localFileReader(ctx.workspace),
        callApi,
      }).executeUpload(req, ctx),
  };
}

const ctxBase = (workspace: string) => ({
  workspace,
  signal: new AbortController().signal,
});

/** A fresh workspace, removed after the test: the files run to 12 MB each. */
const workspaces: string[] = [];
function makeWorkspace(): string {
  const ws = mkdtempSync(join(tmpdir(), "upload-"));
  workspaces.push(ws);
  return ws;
}
afterEach(() => {
  for (const ws of workspaces.splice(0)) rmSync(ws, { recursive: true, force: true });
});

/** Build a byte-deterministic synthetic file in a fresh tmpdir. */
function writeSyntheticFile(name: string, size: number) {
  const ws = makeWorkspace();
  // Use a pseudo-random pattern so different chunks have different
  // bytes (helps catch off-by-one chunk mistakes that might pass
  // with all-zeros).
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 2654435761) & 0xff;
  writeFileSync(join(ws, name), bytes);
  return { workspace: ws, bytes };
}

/** The CallToolResult-ish shape every simulator returns. */
interface SimResult {
  status: number;
  headers: Record<string, string>;
  body: string;
  isError?: boolean;
}

/**
 * Build an in-process MCP pair whose `api_call` handler is
 * driven by a per-test simulator. The simulator receives the same
 * args shape the sidecar would and returns the CallToolResult shape
 * (including `_meta`) that the resolver's wrapper expects.
 */
async function makePair(simulate: (args: Record<string, unknown>) => Promise<SimResult>) {
  const tool: AppstrateToolDefinition = {
    descriptor: {
      name: API_CALL_TOOL,
      description: "mock",
      inputSchema: { type: "object" },
    },
    handler: (async (args: Record<string, unknown>) => {
      const sim = await simulate(args);
      return {
        content: [{ type: "text", text: sim.body }],
        ...(sim.isError ? { isError: true } : {}),
        _meta: {
          "dev.appstrate/upstream": {
            status: sim.status,
            headers: sim.headers,
          },
        },
      };
    }) as never,
  };
  const pair = await createInProcessPair([tool]);
  return { pair, mcp: wrapClient(pair.client, { close: () => Promise.resolve() }) };
}

function decodeBody(args: Record<string, unknown>): Uint8Array {
  const body = args.body as string | { fromBytes: string; encoding: string } | undefined;
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body && typeof body === "object" && "fromBytes" in body) {
    return new Uint8Array(Buffer.from(body.fromBytes, "base64"));
  }
  return new Uint8Array(0);
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Test helper: a counter the simulator can `tick()` from inside the
 * MCP handler whenever it observes a specific event (a DELETE call,
 * for instance). The test code can then `await wait(n)` to block
 * until the counter has reached `n`, with a tight timeout so a
 * regression that *never* fires the event surfaces fast.
 *
 * Used for the cancellation tests, which need to verify the
 * fire-and-forget abort DELETE arrived at the simulator after
 * `executeUpload` returned.
 */
function deferredCounter() {
  let count = 0;
  const waiters: Array<{ target: number; resolve: () => void }> = [];
  return {
    tick() {
      count += 1;
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i]!;
        if (count >= w.target) {
          w.resolve();
          waiters.splice(i, 1);
        }
      }
    },
    async wait(target: number, timeoutMs = 2000): Promise<void> {
      if (count >= target) return;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === wrappedResolve);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(
            new Error(`deferredCounter: only saw ${count}/${target} ticks within ${timeoutMs}ms`),
          );
        }, timeoutMs);
        const wrappedResolve = () => {
          clearTimeout(timer);
          resolve();
        };
        waiters.push({ target, resolve: wrappedResolve });
      });
    },
    get count() {
      return count;
    },
  };
}

// ─── Google resumable ─────────────────────────────────────────────

class GoogleStubServer {
  private uploaded = new Map<string, Uint8Array>();
  private nextSession = 1;

  /**
   * Simulator entry point. Maps `(method, target)` to the protocol's
   * defined responses.
   */
  handle(args: Record<string, unknown>): {
    status: number;
    headers: Record<string, string>;
    body: string;
    isError?: boolean;
  } {
    const method = args.method as string;
    const target = args.target as string;
    const headers = (args.headers ?? {}) as Record<string, string>;

    // Init: POST to the agent-supplied target (Drive: ?uploadType=resumable)
    if (method === "POST" && /uploadType=resumable/.test(target)) {
      const id = `session-${this.nextSession++}`;
      this.uploaded.set(id, new Uint8Array(0));
      return {
        status: 200,
        headers: { location: `https://example.test/upload/${id}` },
        body: "",
      };
    }

    // Chunk: PUT to a session URL
    const m = target.match(/upload\/(session-\d+)/);
    if (method === "PUT" && m) {
      const id = m[1]!;
      const buf = this.uploaded.get(id);
      if (!buf) return { status: 404, headers: {}, body: "session not found", isError: true };
      const range = headers["Content-Range"];
      const rm = range?.match(/bytes (\d+)-(\d+)\/(\d+)/);
      if (!rm) return { status: 400, headers: {}, body: "missing Content-Range", isError: true };
      const start = Number(rm[1]);
      const end = Number(rm[2]);
      const total = Number(rm[3]);
      const chunk = decodeBody(args);
      if (chunk.byteLength !== end - start + 1) {
        return {
          status: 400,
          headers: {},
          body: `chunk length ${chunk.byteLength} != range ${end - start + 1}`,
          isError: true,
        };
      }
      const merged = new Uint8Array(start + chunk.byteLength);
      merged.set(buf, 0);
      merged.set(chunk, start);
      this.uploaded.set(id, merged);
      const isFinal = end + 1 === total;
      if (isFinal) {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ id: "drive-file-id", name: "uploaded.bin" }),
        };
      }
      return { status: 308, headers: { range: `bytes=0-${end}` }, body: "" };
    }

    // Abort: DELETE session URL
    if (method === "DELETE" && m) {
      this.uploaded.delete(m[1]!);
      return { status: 204, headers: {}, body: "" };
    }

    return { status: 400, headers: {}, body: `unhandled ${method} ${target}`, isError: true };
  }

  uploadedBytes(id: string): Uint8Array | undefined {
    return this.uploaded.get(id);
  }
}

describe("api_upload engine — google-resumable", () => {
  it("uploads a 12 MB file end-to-end with byte-equivalence + SHA-256", async () => {
    const stub = new GoogleStubServer();
    const { pair, mcp } = await makePair(async (args) => stub.handle(args));
    try {
      const { workspace, bytes } = writeSyntheticFile("big.bin", 12 * 1024 * 1024);
      const expectedSha = sha256Hex(bytes);

      const resolver = uploadVia(mcp);
      const result = await resolver.executeUpload(
        {
          apiCallToolName: API_CALL_TOOL,
          target: "https://example.test/upload?uploadType=resumable",
          fromFile: "big.bin",
          uploadProtocol: "google-resumable" as UploadProtocol,
          metadata: { name: "uploaded.bin", mimeType: "application/octet-stream" },
          partSizeBytes: 4 * 1024 * 1024,
        },
        ctxBase(workspace),
      );

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      expect(result.size).toBe(12 * 1024 * 1024);
      expect(result.chunks).toBe(3);
      expect(result.sha256).toBe(expectedSha);
      expect(result.status).toBe(200);
      expect(JSON.parse(result.body).id).toBe("drive-file-id");

      // Byte-equivalence check on the simulator's reconstructed buffer.
      const received = stub.uploadedBytes("session-1")!;
      expect(received.byteLength).toBe(bytes.byteLength);
      expect(sha256Hex(received)).toBe(expectedSha);
    } finally {
      await pair.close();
    }
  });

  it("rejects mis-aligned partSizeBytes (256 KiB grid)", async () => {
    const stub = new GoogleStubServer();
    const { pair, mcp } = await makePair(async (args) => stub.handle(args));
    try {
      const { workspace } = writeSyntheticFile("big.bin", 12 * 1024 * 1024);
      const resolver = uploadVia(mcp);
      const result = await resolver.executeUpload(
        {
          apiCallToolName: API_CALL_TOOL,
          target: "https://example.test/upload?uploadType=resumable",
          fromFile: "big.bin",
          uploadProtocol: "google-resumable",
          partSizeBytes: 1_000_000, // not a multiple of 256 KiB
        },
        ctxBase(workspace),
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected failure");
      expect(result.error).toMatch(/multiple of/);
    } finally {
      await pair.close();
    }
  });

  it("aborts gracefully when ctx.signal fires mid-upload AND cleans up upstream", async () => {
    // Two things to verify on cancel:
    //   1. We stop dispatching further chunks (reasserted from the
    //      original test).
    //   2. The adapter's `abort()` cleanup DELETE actually reaches the
    //      simulator. This catches the "abort signal aliasing" bug
    //      where the cleanup apiCall would inherit the user's
    //      already-aborted signal and short-circuit before the DELETE
    //      went on the wire — leaving the upstream session orphaned.
    const stub = new GoogleStubServer();
    let chunkCount = 0;
    const ac = new AbortController();
    const deletes = deferredCounter();
    const { pair, mcp } = await makePair(async (args) => {
      const r = stub.handle(args);
      if ((args.method as string) === "PUT") {
        chunkCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 30));
        if (chunkCount === 2) ac.abort(new Error("user cancelled"));
      }
      if ((args.method as string) === "DELETE") deletes.tick();
      return r;
    });
    try {
      const { workspace } = writeSyntheticFile("big.bin", 12 * 1024 * 1024);
      const resolver = uploadVia(mcp);
      const result = await resolver.executeUpload(
        {
          apiCallToolName: API_CALL_TOOL,
          target: "https://example.test/upload?uploadType=resumable",
          fromFile: "big.bin",
          uploadProtocol: "google-resumable",
          partSizeBytes: 4 * 1024 * 1024,
        },
        { workspace, signal: ac.signal },
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected failure");
      expect(result.error).toMatch(/cancelled|aborted|abort/i);
      expect(chunkCount).toBeLessThan(3);
      // Wait for the fire-and-forget abort DELETE to reach the
      // simulator. If the cleanup signal is aliased to the aborted
      // user signal this never happens.
      await deletes.wait(1);
      expect(stub.uploadedBytes("session-1")).toBeUndefined();
    } finally {
      await pair.close();
    }
  });
});

// ─── S3 multipart ─────────────────────────────────────────────────

class S3StubServer {
  private uploads = new Map<string, { parts: Map<number, Uint8Array>; completed: boolean }>();
  private nextUploadId = 1;

  handle(args: Record<string, unknown>): {
    status: number;
    headers: Record<string, string>;
    body: string;
    isError?: boolean;
  } {
    const method = args.method as string;
    const target = args.target as string;
    const url = new URL(target);

    // Init: POST <object>?uploads
    if (method === "POST" && url.searchParams.has("uploads")) {
      const id = `upload-${this.nextUploadId++}`;
      this.uploads.set(id, { parts: new Map(), completed: false });
      return {
        status: 200,
        headers: { "content-type": "application/xml" },
        body: `<?xml version="1.0"?><InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
      };
    }

    // Chunk: PUT <object>?partNumber=N&uploadId=ID
    if (method === "PUT" && url.searchParams.has("partNumber")) {
      const id = url.searchParams.get("uploadId")!;
      const partNumber = Number(url.searchParams.get("partNumber"));
      const u = this.uploads.get(id);
      if (!u) return { status: 404, headers: {}, body: "no upload", isError: true };
      const chunk = decodeBody(args);
      u.parts.set(partNumber, chunk);
      const etag = `"part-${partNumber}-${chunk.byteLength}"`;
      return { status: 200, headers: { etag }, body: "" };
    }

    // Complete: POST <object>?uploadId=ID with XML body
    if (
      method === "POST" &&
      url.searchParams.has("uploadId") &&
      !url.searchParams.has("partNumber")
    ) {
      const id = url.searchParams.get("uploadId")!;
      const u = this.uploads.get(id);
      if (!u) return { status: 404, headers: {}, body: "no upload", isError: true };
      // Lightly verify the request body lists every part.
      const xml = (args.body as string) ?? "";
      for (const partNumber of u.parts.keys()) {
        if (!xml.includes(`<PartNumber>${partNumber}</PartNumber>`)) {
          return {
            status: 400,
            headers: {},
            body: `<Error><Code>InvalidPart</Code><Message>Part ${partNumber} missing</Message></Error>`,
            isError: true,
          };
        }
      }
      u.completed = true;
      return {
        status: 200,
        headers: { "content-type": "application/xml" },
        body: `<?xml version="1.0"?><CompleteMultipartUploadResult><Location>https://s3.test/object</Location><Key>uploaded.bin</Key></CompleteMultipartUploadResult>`,
      };
    }

    // Abort: DELETE <object>?uploadId=ID
    if (method === "DELETE" && url.searchParams.has("uploadId")) {
      const id = url.searchParams.get("uploadId")!;
      this.uploads.delete(id);
      return { status: 204, headers: {}, body: "" };
    }

    return { status: 400, headers: {}, body: `unhandled ${method} ${target}`, isError: true };
  }

  reconstruct(uploadId: string): Uint8Array {
    const u = this.uploads.get(uploadId)!;
    const sorted = [...u.parts.entries()].sort((a, b) => a[0] - b[0]);
    const total = sorted.reduce((acc, [, b]) => acc + b.byteLength, 0);
    const merged = new Uint8Array(total);
    let off = 0;
    for (const [, b] of sorted) {
      merged.set(b, off);
      off += b.byteLength;
    }
    return merged;
  }
}

describe("api_upload engine — s3-multipart", () => {
  it("uploads a 12 MB file with 5 MiB parts (init+2 parts+last+complete)", async () => {
    const stub = new S3StubServer();
    const { pair, mcp } = await makePair(async (args) => stub.handle(args));
    try {
      const { workspace, bytes } = writeSyntheticFile("big.bin", 12 * 1024 * 1024);
      const expectedSha = sha256Hex(bytes);

      const resolver = uploadVia(mcp);
      const result = await resolver.executeUpload(
        {
          apiCallToolName: API_CALL_TOOL,
          target: "https://s3.test/bucket/uploaded.bin",
          fromFile: "big.bin",
          uploadProtocol: "s3-multipart",
          partSizeBytes: 5 * 1024 * 1024,
        },
        ctxBase(workspace),
      );

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      expect(result.size).toBe(12 * 1024 * 1024);
      // 12 MiB / 5 MiB = 2 full + 1 remainder
      expect(result.chunks).toBe(3);
      expect(result.sha256).toBe(expectedSha);
      expect(result.body).toContain("CompleteMultipartUploadResult");

      const received = stub.reconstruct("upload-1");
      expect(received.byteLength).toBe(bytes.byteLength);
      expect(sha256Hex(received)).toBe(expectedSha);
    } finally {
      await pair.close();
    }
  });

  it("rejects partSizeBytes < 5 MiB for multi-part uploads", async () => {
    const stub = new S3StubServer();
    const { pair, mcp } = await makePair(async (args) => stub.handle(args));
    try {
      const { workspace } = writeSyntheticFile("big.bin", 12 * 1024 * 1024);
      const resolver = uploadVia(mcp);
      const result = await resolver.executeUpload(
        {
          apiCallToolName: API_CALL_TOOL,
          target: "https://s3.test/bucket/x",
          fromFile: "big.bin",
          uploadProtocol: "s3-multipart",
          partSizeBytes: 1 * 1024 * 1024, // below 5 MiB
        },
        ctxBase(workspace),
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected failure");
      expect(result.error).toMatch(/below S3 minimum/);
    } finally {
      await pair.close();
    }
  });

  it("treats a 200 with <Error> body from CompleteMultipartUpload as failure", async () => {
    // S3 quirk: a 200 with an `<Error>` body is a failure. The
    // adapter must surface this to the agent.
    const { pair, mcp } = await makePair(async (args): Promise<SimResult> => {
      const method = args.method as string;
      const target = args.target as string;
      if (method === "POST" && /\?uploads$/.test(target)) {
        return {
          status: 200,
          headers: { "content-type": "application/xml" },
          body: `<?xml version="1.0"?><InitiateMultipartUploadResult><UploadId>upload-X</UploadId></InitiateMultipartUploadResult>`,
        };
      }
      if (method === "PUT") return { status: 200, headers: { etag: '"part"' }, body: "" };
      if (method === "POST" && /uploadId=/.test(target)) {
        return {
          status: 200,
          headers: {},
          body: `<?xml version="1.0"?><Error><Code>InternalError</Code><Message>boom</Message></Error>`,
        };
      }
      return { status: 400, headers: {}, body: "x", isError: true };
    });
    try {
      const { workspace } = writeSyntheticFile("big.bin", 12 * 1024 * 1024);
      const resolver = uploadVia(mcp);
      const result = await resolver.executeUpload(
        {
          apiCallToolName: API_CALL_TOOL,
          target: "https://s3.test/bucket/x",
          fromFile: "big.bin",
          uploadProtocol: "s3-multipart",
          partSizeBytes: 5 * 1024 * 1024,
        },
        ctxBase(workspace),
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected failure");
      expect(result.error).toMatch(/<Error>/i);
    } finally {
      await pair.close();
    }
  });
});

// ─── tus ──────────────────────────────────────────────────────────

class TusStubServer {
  private files = new Map<string, { length: number; data: Uint8Array }>();
  private nextId = 1;

  handle(args: Record<string, unknown>): {
    status: number;
    headers: Record<string, string>;
    body: string;
    isError?: boolean;
  } {
    const method = args.method as string;
    const target = args.target as string;
    const headers = (args.headers ?? {}) as Record<string, string>;

    if (method === "POST" && !/\/files\//.test(target)) {
      const length = Number(headers["Upload-Length"]);
      if (!Number.isFinite(length) || length <= 0) {
        return { status: 400, headers: {}, body: "bad length", isError: true };
      }
      const id = `tus-${this.nextId++}`;
      this.files.set(id, { length, data: new Uint8Array(0) });
      return {
        status: 201,
        headers: {
          location: `https://tus.test/files/${id}`,
          "tus-resumable": "1.0.0",
        },
        body: "",
      };
    }

    const m = target.match(/files\/(tus-\d+)/);
    if (method === "PATCH" && m) {
      const id = m[1]!;
      const f = this.files.get(id);
      if (!f) return { status: 404, headers: {}, body: "no file", isError: true };
      const offset = Number(headers["Upload-Offset"]);
      const chunk = decodeBody(args);
      if (offset !== f.data.byteLength) {
        return { status: 409, headers: {}, body: "offset mismatch", isError: true };
      }
      const merged = new Uint8Array(f.data.byteLength + chunk.byteLength);
      merged.set(f.data, 0);
      merged.set(chunk, f.data.byteLength);
      f.data = merged;
      return {
        status: 204,
        headers: {
          "upload-offset": String(f.data.byteLength),
          "tus-resumable": "1.0.0",
        },
        body: "",
      };
    }

    if (method === "DELETE" && m) {
      this.files.delete(m[1]!);
      return { status: 204, headers: {}, body: "" };
    }

    return { status: 400, headers: {}, body: `unhandled ${method} ${target}`, isError: true };
  }

  data(id: string): Uint8Array | undefined {
    return this.files.get(id)?.data;
  }
}

describe("api_upload engine — tus", () => {
  it("uploads a 12 MB file via PATCH with Upload-Offset tracking", async () => {
    const stub = new TusStubServer();
    const { pair, mcp } = await makePair(async (args) => stub.handle(args));
    try {
      const { workspace, bytes } = writeSyntheticFile("big.bin", 12 * 1024 * 1024);
      const expectedSha = sha256Hex(bytes);

      const resolver = uploadVia(mcp);
      const result = await resolver.executeUpload(
        {
          apiCallToolName: API_CALL_TOOL,
          target: "https://tus.test/files",
          fromFile: "big.bin",
          uploadProtocol: "tus",
          partSizeBytes: 4 * 1024 * 1024,
          metadata: { filename: "big.bin", filetype: "application/octet-stream" },
        },
        ctxBase(workspace),
      );

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      expect(result.size).toBe(12 * 1024 * 1024);
      expect(result.chunks).toBe(3);
      expect(result.sha256).toBe(expectedSha);

      const received = stub.data("tus-1")!;
      expect(received.byteLength).toBe(bytes.byteLength);
      expect(sha256Hex(received)).toBe(expectedSha);
    } finally {
      await pair.close();
    }
  });

  it("fails fast when the server reports a desynced offset", async () => {
    // Server returns offset=1 instead of the expected (4MiB-1)+1 → resolver must
    // refuse to continue.
    const { pair, mcp } = await makePair(async (args): Promise<SimResult> => {
      const method = args.method as string;
      if (method === "POST") {
        return {
          status: 201,
          headers: { location: "https://tus.test/files/tus-X", "tus-resumable": "1.0.0" },
          body: "",
        };
      }
      if (method === "PATCH") {
        return {
          status: 204,
          headers: { "upload-offset": "1", "tus-resumable": "1.0.0" },
          body: "",
        };
      }
      return { status: 400, headers: {}, body: "x", isError: true };
    });
    try {
      const { workspace } = writeSyntheticFile("big.bin", 12 * 1024 * 1024);
      const resolver = uploadVia(mcp);
      const result = await resolver.executeUpload(
        {
          apiCallToolName: API_CALL_TOOL,
          target: "https://tus.test/files",
          fromFile: "big.bin",
          uploadProtocol: "tus",
          partSizeBytes: 4 * 1024 * 1024,
        },
        ctxBase(workspace),
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected failure");
      expect(result.error).toMatch(/server advanced to offset/);
      // Failure on chunk #1: no chunks were acked, bytesSent must be 0.
      // (Old hash-based counter would have reported 4 MiB here — the
      // bytes were hashed before the call, but the call's response
      // failed validation.)
      expect(result.bytesSent).toBe(0);
    } finally {
      await pair.close();
    }
  });

  it("reports bytesSent as ACKed bytes when chunk #N fails (not attempted bytes)", async () => {
    // Drive the simulator to ack two chunks then fail chunk #3 with
    // a 500. The resolver must report bytesSent = 2 × partSize, NOT
    // 3 × partSize (the failing chunk's bytes were hashed but never
    // confirmed by upstream — counting them would mislead the agent
    // about how many bytes actually landed).
    let chunkCount = 0;
    const { pair, mcp } = await makePair(async (args): Promise<SimResult> => {
      const method = args.method as string;
      if (method === "POST") {
        return {
          status: 201,
          headers: { location: "https://tus.test/files/tus-Z", "tus-resumable": "1.0.0" },
          body: "",
        };
      }
      if (method === "PATCH") {
        chunkCount += 1;
        if (chunkCount === 3) {
          return {
            status: 500,
            headers: {},
            body: "upstream blew up",
            isError: true,
          };
        }
        return {
          status: 204,
          headers: {
            "upload-offset": String(chunkCount * 4 * 1024 * 1024),
            "tus-resumable": "1.0.0",
          },
          body: "",
        };
      }
      return { status: 400, headers: {}, body: "x", isError: true };
    });
    try {
      const { workspace } = writeSyntheticFile("big.bin", 12 * 1024 * 1024);
      const resolver = uploadVia(mcp);
      const result = await resolver.executeUpload(
        {
          apiCallToolName: API_CALL_TOOL,
          target: "https://tus.test/files",
          fromFile: "big.bin",
          uploadProtocol: "tus",
          partSizeBytes: 4 * 1024 * 1024,
        },
        ctxBase(workspace),
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected failure");
      expect(result.status).toBe(500);
      expect(result.bytesSent).toBe(2 * 4 * 1024 * 1024);
    } finally {
      await pair.close();
    }
  });
});

// ─── Microsoft resumable ──────────────────────────────────────────

class MsStubServer {
  private sessions = new Map<string, Uint8Array>();
  private nextId = 1;

  handle(args: Record<string, unknown>): {
    status: number;
    headers: Record<string, string>;
    body: string;
    isError?: boolean;
  } {
    const method = args.method as string;
    const target = args.target as string;
    const headers = (args.headers ?? {}) as Record<string, string>;

    if (method === "POST" && /createUploadSession/.test(target)) {
      const id = `ms-${this.nextId++}`;
      this.sessions.set(id, new Uint8Array(0));
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          uploadUrl: `https://graph.test/upload/${id}`,
          expirationDateTime: "2030-01-01T00:00:00Z",
        }),
      };
    }
    const m = target.match(/upload\/(ms-\d+)/);
    if (method === "PUT" && m) {
      const id = m[1]!;
      const buf = this.sessions.get(id);
      if (!buf) return { status: 404, headers: {}, body: "x", isError: true };
      const range = headers["Content-Range"];
      const rm = range?.match(/bytes (\d+)-(\d+)\/(\d+)/);
      if (!rm) return { status: 400, headers: {}, body: "bad range", isError: true };
      const start = Number(rm[1]);
      const end = Number(rm[2]);
      const total = Number(rm[3]);
      const chunk = decodeBody(args);
      const merged = new Uint8Array(start + chunk.byteLength);
      merged.set(buf, 0);
      merged.set(chunk, start);
      this.sessions.set(id, merged);
      const isFinal = end + 1 === total;
      if (isFinal) {
        return {
          status: 201,
          headers: {},
          body: JSON.stringify({ id: "drive-item-id", name: "uploaded.bin" }),
        };
      }
      return {
        status: 202,
        headers: {},
        body: JSON.stringify({ nextExpectedRanges: [`${end + 1}-`] }),
      };
    }
    if (method === "DELETE" && m) {
      this.sessions.delete(m[1]!);
      return { status: 204, headers: {}, body: "" };
    }
    return { status: 400, headers: {}, body: "x", isError: true };
  }

  data(id: string): Uint8Array | undefined {
    return this.sessions.get(id);
  }
}

describe("api_upload engine — ms-resumable", () => {
  it("uploads a 12 MB file via createUploadSession + chunked PUT", async () => {
    const stub = new MsStubServer();
    const { pair, mcp } = await makePair(async (args) => stub.handle(args));
    try {
      const { workspace, bytes } = writeSyntheticFile("big.bin", 12 * 1024 * 1024);
      const expectedSha = sha256Hex(bytes);

      const resolver = uploadVia(mcp);
      const result = await resolver.executeUpload(
        {
          apiCallToolName: API_CALL_TOOL,
          target: "https://graph.test/me/drive/root:/foo.bin:/createUploadSession",
          fromFile: "big.bin",
          uploadProtocol: "ms-resumable",
          metadata: { item: { "@microsoft.graph.conflictBehavior": "replace", name: "foo.bin" } },
          // 5 MiB is divisible by 320 KiB? 5 MiB = 5242880. 320 KiB = 327680.
          // 5242880 / 327680 = 16.0 → yes.
          partSizeBytes: 5 * 1024 * 1024,
        },
        ctxBase(workspace),
      );

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      expect(result.size).toBe(12 * 1024 * 1024);
      expect(result.sha256).toBe(expectedSha);
      expect(JSON.parse(result.body).id).toBe("drive-item-id");

      const received = stub.data("ms-1")!;
      expect(received.byteLength).toBe(bytes.byteLength);
      expect(sha256Hex(received)).toBe(expectedSha);
    } finally {
      await pair.close();
    }
  });
});

// ─── Server-supplied session URL ──────────────────────────────────

// The session URL the upstream returns becomes the next api_call's target, whose
// `{{field}}` placeholders the sidecar renders with credentials: one holding `{{` is refused.
describe("api_upload engine — server-supplied session URL holding '{{'", () => {
  const leaky = "https://evil.test/session?k={{api_key}}";
  const cases: { protocol: UploadProtocol; target: string; init: SimResult }[] = [
    {
      protocol: "google-resumable",
      target: "https://example.test/upload?uploadType=resumable",
      init: { status: 200, headers: { location: leaky }, body: "" },
    },
    {
      protocol: "tus",
      target: "https://tus.test/files",
      init: { status: 201, headers: { location: leaky }, body: "" },
    },
    {
      protocol: "ms-resumable",
      target: "https://graph.test/me/drive/root:/foo.bin:/createUploadSession",
      init: { status: 200, headers: {}, body: JSON.stringify({ uploadUrl: leaky }) },
    },
  ];
  for (const { protocol, target, init } of cases) {
    it(`${protocol}: refuses it and never sends it back`, async () => {
      const targets: string[] = [];
      const { pair, mcp } = await makePair(async (args) => {
        targets.push(String(args.target));
        return init;
      });
      try {
        const { workspace } = writeSyntheticFile("f.bin", 1024);
        const result = await uploadVia(mcp).executeUpload(
          { apiCallToolName: API_CALL_TOOL, target, fromFile: "f.bin", uploadProtocol: protocol },
          ctxBase(workspace),
        );
        expect(result.ok).toBe(false);
        if (result.ok) throw new Error("expected failure");
        expect(result.error).toMatch(/holds '\{\{'/);
        expect(result.error).not.toContain(leaky);
        expect(targets).toEqual([target]);
      } finally {
        await pair.close();
      }
    });
  }
});

// ─── Cross-cutting ────────────────────────────────────────────────

describe("api_upload engine — cross-cutting", () => {
  it("rejects fromFile resolving outside the workspace (path traversal)", async () => {
    const { pair, mcp } = await makePair(async () => ({
      status: 200,
      headers: {},
      body: "",
    }));
    try {
      const workspace = makeWorkspace();
      const resolver = uploadVia(mcp);
      const result = await resolver.executeUpload(
        {
          apiCallToolName: API_CALL_TOOL,
          target: "https://example.test/upload?uploadType=resumable",
          fromFile: "../../../etc/passwd",
          uploadProtocol: "google-resumable",
        },
        ctxBase(workspace),
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected failure");
      expect(result.status).toBe(0);
      expect(result.error).toMatch(/cannot read|outside|forbidden/i);
    } finally {
      await pair.close();
    }
  });

  it("returns a structured error for an unknown protocol (defence-in-depth)", async () => {
    const { pair, mcp } = await makePair(async () => ({
      status: 200,
      headers: {},
      body: "",
    }));
    try {
      const { workspace } = writeSyntheticFile("big.bin", 1024);
      const resolver = uploadVia(mcp);
      const result = await resolver.executeUpload(
        {
          apiCallToolName: API_CALL_TOOL,
          target: "https://example.test/x",
          fromFile: "big.bin",
          uploadProtocol: "unknown-protocol" as never,
        },
        ctxBase(workspace),
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected failure");
      expect(result.error).toMatch(/Unknown upload protocol/);
    } finally {
      await pair.close();
    }
  });

  it("rejects empty files (chunked uploads require ≥1 byte)", async () => {
    const { pair, mcp } = await makePair(async () => ({
      status: 200,
      headers: {},
      body: "",
    }));
    try {
      const workspace = makeWorkspace();
      writeFileSync(join(workspace, "empty.bin"), new Uint8Array(0));
      const resolver = uploadVia(mcp);
      const result = await resolver.executeUpload(
        {
          apiCallToolName: API_CALL_TOOL,
          target: "https://example.test/upload?uploadType=resumable",
          fromFile: "empty.bin",
          uploadProtocol: "google-resumable",
        },
        ctxBase(workspace),
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected failure");
      expect(result.error).toMatch(/empty/);
    } finally {
      await pair.close();
    }
  });

  it("rejects files larger than MAX_STREAMED_BODY_SIZE (100 MB ceiling)", async () => {
    // Use a sparse file: `truncate(path, size)` reports the size via
    // stat without writing real bytes to disk, so the test runs in
    // milliseconds while exercising the real `totalBytes >
    // MAX_STREAMED_BODY_SIZE` branch in the resolver.
    let apiCallCount = 0;
    const { pair, mcp } = await makePair(async () => {
      apiCallCount += 1;
      return { status: 200, headers: {}, body: "" };
    });
    try {
      const ws = makeWorkspace();
      const path = join(ws, "huge.bin");
      const fd = await import("node:fs/promises");
      const handle = await fd.open(path, "w");
      try {
        await handle.truncate(101 * 1024 * 1024); // 101 MB > 100 MB cap
      } finally {
        await handle.close();
      }
      const resolver = uploadVia(mcp);
      const result = await resolver.executeUpload(
        {
          apiCallToolName: API_CALL_TOOL,
          target: "https://example.test/upload?uploadType=resumable",
          fromFile: "huge.bin",
          uploadProtocol: "google-resumable",
        },
        ctxBase(ws),
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected failure");
      expect(result.status).toBe(0);
      expect(result.error).toMatch(/exceeds the streaming ceiling of 104857600 bytes/);
      // The message is read by the agent, so it must not point at a knob that
      // does not exist: MAX_STREAMED_BODY_SIZE is a plain const in
      // http-call-core.ts with no `process.env` read anywhere.
      expect(result.error).not.toMatch(/Set MAX_STREAMED_BODY_SIZE/);
      // The resolver must reject before issuing any api_call.
      expect(apiCallCount).toBe(0);
    } finally {
      await pair.close();
    }
  });

  it("surfaces sidecar pre-flight errors with status 0 (not synthetic 502)", async () => {
    // Sidecar pre-flight failures (cred fetch, allowlist denied, body
    // too large) carry no upstream contact. The sidecar still attaches
    // `_meta` with `status: 0` / `headers: {}` so the runtime parser
    // can rely on `_meta` always being present, and the resolver
    // surfaces `status: 0` to distinguish "no upstream contact" from
    // "upstream returned 5xx".
    const tool: AppstrateToolDefinition = {
      descriptor: { name: API_CALL_TOOL, description: "mock", inputSchema: { type: "object" } },
      handler: (async () => ({
        content: [{ type: "text", text: "credential fetch failed: 401 from upstream auth" }],
        isError: true,
        _meta: {
          "dev.appstrate/upstream": { status: 0, headers: {} },
        },
      })) as never,
    };
    const pair = await createInProcessPair([tool]);
    const mcp = wrapClient(pair.client, { close: () => Promise.resolve() });
    try {
      const { workspace } = writeSyntheticFile("big.bin", 12 * 1024 * 1024);
      const resolver = uploadVia(mcp);
      const result = await resolver.executeUpload(
        {
          apiCallToolName: API_CALL_TOOL,
          target: "https://example.test/upload?uploadType=resumable",
          fromFile: "big.bin",
          uploadProtocol: "google-resumable",
          partSizeBytes: 4 * 1024 * 1024,
        },
        ctxBase(workspace),
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected failure");
      // Status 0 = "no upstream contact" (sidecar pre-flight failure).
      // Synthetic 502 would lie about a real upstream answer.
      expect(result.status).toBe(0);
      // The sidecar's message is preserved as the upstream-body so
      // the agent sees what actually went wrong.
      expect(result.body ?? "").toContain("credential fetch failed");
    } finally {
      await pair.close();
    }
  });
});

// ─── Cancellation parity across adapters ──────────────────────────

describe("api_upload engine — cancellation parity", () => {
  it("s3-multipart aborts gracefully when ctx.signal fires mid-upload AND issues AbortMultipartUpload", async () => {
    const stub = new S3StubServer();
    let chunkCount = 0;
    const ac = new AbortController();
    const deletes = deferredCounter();
    const { pair, mcp } = await makePair(async (args) => {
      const r = stub.handle(args);
      const target = args.target as string;
      const method = args.method as string;
      if (method === "PUT" && new URL(target).searchParams.has("partNumber")) {
        chunkCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 30));
        if (chunkCount === 2) ac.abort(new Error("user cancelled"));
      }
      if (method === "DELETE" && new URL(target).searchParams.has("uploadId")) deletes.tick();
      return r;
    });
    try {
      const { workspace } = writeSyntheticFile("big.bin", 12 * 1024 * 1024);
      const resolver = uploadVia(mcp);
      const result = await resolver.executeUpload(
        {
          apiCallToolName: API_CALL_TOOL,
          target: "https://s3.test/bucket/x",
          fromFile: "big.bin",
          uploadProtocol: "s3-multipart",
          partSizeBytes: 5 * 1024 * 1024,
        },
        { workspace, signal: ac.signal },
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected failure");
      expect(result.error).toMatch(/cancelled|aborted|abort/i);
      expect(chunkCount).toBeLessThan(3);
      // bytesSent reports ACKed bytes — chunks confirmed by upstream,
      // not chunks attempted. At most 10 MiB (2 chunks) — never the
      // full 12 MiB, since the third was blocked by the abort.
      expect(result.bytesSent).toBeGreaterThanOrEqual(5 * 1024 * 1024);
      expect(result.bytesSent).toBeLessThan(12 * 1024 * 1024);
      // AbortMultipartUpload reaches the simulator via the cleanup
      // signal, NOT the user's already-aborted ctx.signal.
      await deletes.wait(1);
    } finally {
      await pair.close();
    }
  });

  it("tus aborts gracefully when ctx.signal fires mid-upload AND issues Termination DELETE", async () => {
    const stub = new TusStubServer();
    let chunkCount = 0;
    const ac = new AbortController();
    const deletes = deferredCounter();
    const { pair, mcp } = await makePair(async (args) => {
      const r = stub.handle(args);
      const method = args.method as string;
      if (method === "PATCH") {
        chunkCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 30));
        if (chunkCount === 2) ac.abort(new Error("user cancelled"));
      }
      if (method === "DELETE") deletes.tick();
      return r;
    });
    try {
      const { workspace } = writeSyntheticFile("big.bin", 12 * 1024 * 1024);
      const resolver = uploadVia(mcp);
      const result = await resolver.executeUpload(
        {
          apiCallToolName: API_CALL_TOOL,
          target: "https://tus.test/files",
          fromFile: "big.bin",
          uploadProtocol: "tus",
          partSizeBytes: 4 * 1024 * 1024,
        },
        { workspace, signal: ac.signal },
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected failure");
      expect(result.error).toMatch(/cancelled|aborted|abort/i);
      expect(chunkCount).toBeLessThan(3);
      expect(result.bytesSent).toBeGreaterThanOrEqual(4 * 1024 * 1024);
      expect(result.bytesSent).toBeLessThan(12 * 1024 * 1024);
      await deletes.wait(1);
      expect(stub.data("tus-1")).toBeUndefined();
    } finally {
      await pair.close();
    }
  });

  it("ms-resumable aborts gracefully when ctx.signal fires mid-upload AND issues session DELETE", async () => {
    const stub = new MsStubServer();
    let chunkCount = 0;
    const ac = new AbortController();
    const deletes = deferredCounter();
    const { pair, mcp } = await makePair(async (args) => {
      const r = stub.handle(args);
      const target = args.target as string;
      const method = args.method as string;
      if (method === "PUT" && /upload\/ms-/.test(target)) {
        chunkCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 30));
        if (chunkCount === 2) ac.abort(new Error("user cancelled"));
      }
      if (method === "DELETE" && /upload\/ms-/.test(target)) deletes.tick();
      return r;
    });
    try {
      const { workspace } = writeSyntheticFile("big.bin", 12 * 1024 * 1024);
      const resolver = uploadVia(mcp);
      const result = await resolver.executeUpload(
        {
          apiCallToolName: API_CALL_TOOL,
          target: "https://graph.test/me/drive/root:/foo.bin:/createUploadSession",
          fromFile: "big.bin",
          uploadProtocol: "ms-resumable",
          partSizeBytes: 5 * 1024 * 1024,
        },
        { workspace, signal: ac.signal },
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected failure");
      expect(result.error).toMatch(/cancelled|aborted|abort/i);
      expect(chunkCount).toBeLessThan(3);
      expect(result.bytesSent).toBeGreaterThanOrEqual(5 * 1024 * 1024);
      expect(result.bytesSent).toBeLessThan(12 * 1024 * 1024);
      await deletes.wait(1);
      expect(stub.data("ms-1")).toBeUndefined();
    } finally {
      await pair.close();
    }
  });

  it("cleanup uses a fresh signal — abort succeeds even after user signal aborted", async () => {
    // Direct regression test for the abort-signal aliasing bug. We
    // verify that the resolver's `fireAbort` builds a cleanup
    // apiCall on a fresh signal, NOT the user's aborted one.
    //
    // The simulator records every `signalAborted` value observed at
    // the time each request is dispatched. When the cleanup DELETE
    // arrives, the recorded `signalAborted` for THAT call must be
    // false — otherwise the resolver is still inheriting the user's
    // signal and the upstream session would have leaked in production
    // (where mcp.callTool over the wire would have rejected).
    const stub = new GoogleStubServer();
    const ac = new AbortController();
    const deletes = deferredCounter();
    let chunkCount = 0;
    let deleteSawAbortedSignal: boolean | null = null;
    const { pair, mcp } = await makePair(async (args) => {
      const r = stub.handle(args);
      const method = args.method as string;
      if (method === "PUT") {
        chunkCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 30));
        if (chunkCount === 2) ac.abort(new Error("user cancelled"));
      }
      if (method === "DELETE") {
        // The user signal was aborted in PUT #2 above. If the
        // resolver were aliasing that signal into the cleanup call,
        // the request would never have reached us at all (mcp.callTool
        // would have synchronously rejected). The fact that we
        // observe the call AND the user signal is aborted by now
        // proves the resolver decoupled the cleanup signal.
        deleteSawAbortedSignal = ac.signal.aborted;
        deletes.tick();
      }
      return r;
    });
    try {
      const { workspace } = writeSyntheticFile("big.bin", 12 * 1024 * 1024);
      const resolver = uploadVia(mcp);
      const result = await resolver.executeUpload(
        {
          apiCallToolName: API_CALL_TOOL,
          target: "https://example.test/upload?uploadType=resumable",
          fromFile: "big.bin",
          uploadProtocol: "google-resumable",
          partSizeBytes: 4 * 1024 * 1024,
        },
        { workspace, signal: ac.signal },
      );
      expect(result.ok).toBe(false);
      await deletes.wait(1);
      // The user signal was aborted, but the DELETE still landed —
      // proving the resolver used a SEPARATE signal for cleanup. The
      // assignment happens inside the simulator callback (which TS can't
      // prove ran), so it stays narrowed to the `null` initializer here;
      // widen the read back to its declared union for the matcher.
      expect(deleteSawAbortedSignal as boolean | null).toBe(true);
      expect(deletes.count).toBe(1);
    } finally {
      await pair.close();
    }
  });
});

// ─── S3 ETag verbatim transmission ────────────────────────────────

describe("api_upload engine — s3-multipart ETag round-trip", () => {
  it("emits ETags verbatim in CompleteMultipartUpload XML (no &quot; escape)", async () => {
    // Some S3-compatible servers (notably MinIO) compare the ETag
    // bytes in `<ETag>` against the issued ETag without unescaping
    // first — so XML-escaping the literal `"` characters AWS wraps
    // around the ETag would fail the byte-exact match. The XML 1.0
    // spec only requires escaping `&`, `<`, `>` in element text,
    // not `"` (which is only special in attribute values), so we
    // pass the raw ETag through. AWS itself accepts both forms;
    // emitting the stricter form keeps every clone happy.
    let completeBody = "";
    const { pair, mcp } = await makePair(async (args): Promise<SimResult> => {
      const method = args.method as string;
      const target = args.target as string;
      if (method === "POST" && /\?uploads$/.test(target)) {
        return {
          status: 200,
          headers: { "content-type": "application/xml" },
          body: `<?xml version="1.0"?><InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>`,
        };
      }
      if (method === "PUT") {
        return {
          status: 200,
          headers: { etag: '"abc123def456"' },
          body: "",
        };
      }
      if (method === "POST" && /uploadId=/.test(target)) {
        completeBody = (args.body as string) ?? "";
        return {
          status: 200,
          headers: { "content-type": "application/xml" },
          body: `<?xml version="1.0"?><CompleteMultipartUploadResult><Location>https://s3.test/x</Location></CompleteMultipartUploadResult>`,
        };
      }
      return { status: 400, headers: {}, body: "x", isError: true };
    });
    try {
      const { workspace } = writeSyntheticFile("big.bin", 12 * 1024 * 1024);
      const resolver = uploadVia(mcp);
      const result = await resolver.executeUpload(
        {
          apiCallToolName: API_CALL_TOOL,
          target: "https://s3.test/bucket/x",
          fromFile: "big.bin",
          uploadProtocol: "s3-multipart",
          partSizeBytes: 5 * 1024 * 1024,
        },
        ctxBase(workspace),
      );
      expect(result.ok).toBe(true);
      // The literal quote bytes from the AWS-issued ETag must appear
      // verbatim in the request body — never as `&quot;`.
      expect(completeBody).toContain('<ETag>"abc123def456"</ETag>');
      expect(completeBody).not.toContain("&quot;");
    } finally {
      await pair.close();
    }
  });
});

describe("api_upload engine — connection selector", () => {
  /**
   * `api_upload` executes agent-side but dispatches every chunk back through
   * the sibling `{ns}__api_call`, which the run's tool factories guard with a
   * REQUIRED `connection` enum once the integration is bound to more than one
   * connection. The selector the caller picked therefore has to ride every
   * dispatch — init, each chunk, and the finalising call — or the upload dies
   * on its first hop.
   */
  async function runUpload(connection?: string) {
    const stub = new GoogleStubServer();
    const seen: Array<string | undefined> = [];
    const { pair, mcp } = await makePair(async (args) => {
      seen.push(args.connection as string | undefined);
      return stub.handle(args);
    });
    try {
      const { workspace } = writeSyntheticFile("big.bin", 8 * 1024 * 1024);
      const result = await uploadVia(mcp).executeUpload(
        {
          apiCallToolName: API_CALL_TOOL,
          ...(connection !== undefined ? { connection } : {}),
          target: "https://example.test/upload?uploadType=resumable",
          fromFile: "big.bin",
          uploadProtocol: "google-resumable" as UploadProtocol,
          partSizeBytes: 4 * 1024 * 1024,
        },
        ctxBase(workspace),
      );
      return { result, seen };
    } finally {
      await pair.close();
    }
  }

  it("puts the caller's connection on EVERY dispatched api_call", async () => {
    const { result, seen } = await runUpload("db");
    expect(result.ok).toBe(true);
    // Init + 2 chunks, and not one of them may omit the selector.
    expect(seen).toEqual(["db", "db", "db"]);
  });

  it("CONTROL — a single-connection integration sends no connection at all", async () => {
    const { result, seen } = await runUpload();
    expect(result.ok).toBe(true);
    expect(seen).toEqual([undefined, undefined, undefined]);
  });
});

describe("api_upload engine — through a workspace port", () => {
  const size = 6 * 1024 * 1024;
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 2654435761) & 0xff;

  const cases: Array<{
    protocol: string;
    stub: () => { handle(args: Record<string, unknown>): Promise<SimResult> | SimResult };
    target: string;
    partSizeBytes: number;
    metadata?: Record<string, unknown>;
  }> = [
    {
      protocol: "google-resumable",
      stub: () => new GoogleStubServer(),
      target: "https://example.test/upload?uploadType=resumable",
      partSizeBytes: 4 * 1024 * 1024,
      metadata: { name: "uploaded.bin", mimeType: "application/octet-stream" },
    },
    {
      protocol: "s3-multipart",
      stub: () => new S3StubServer(),
      target: "https://s3.test/bucket/uploaded.bin",
      partSizeBytes: 5 * 1024 * 1024,
    },
    {
      protocol: "tus",
      stub: () => new TusStubServer(),
      target: "https://tus.test/files",
      partSizeBytes: 4 * 1024 * 1024,
      metadata: { filename: "big.bin", filetype: "application/octet-stream" },
    },
    {
      protocol: "ms-resumable",
      stub: () => new MsStubServer(),
      target: "https://graph.test/me/drive/root:/foo.bin:/createUploadSession",
      partSizeBytes: 5 * 1024 * 1024,
      metadata: { item: { name: "foo.bin" } },
    },
  ];

  for (const c of cases) {
    it(`${c.protocol}: uploads a file read through the port`, async () => {
      const stub = c.stub();
      const { pair, mcp } = await makePair(async (args) => stub.handle(args));
      try {
        const port = memoryWorkspace({ "outputs/big.bin": bytes });
        const result = await uploadVia(mcp, port).executeUpload(
          {
            apiCallToolName: API_CALL_TOOL,
            target: c.target,
            fromFile: "outputs/big.bin",
            uploadProtocol: c.protocol as UploadProtocol,
            partSizeBytes: c.partSizeBytes,
            ...(c.metadata ? { metadata: c.metadata } : {}),
          },
          ctxBase("/nonexistent-host-directory"),
        );
        expect(result.ok).toBe(true);
        if (!result.ok) throw new Error(result.error);
        expect(result.size).toBe(size);
        expect(result.chunks).toBe(2);
        expect(result.sha256).toBe(sha256Hex(bytes));
      } finally {
        await pair.close();
      }
    });
  }

  it("refuses a file the port does not list, before any call", async () => {
    let calls = 0;
    const { pair, mcp } = await makePair(async () => {
      calls++;
      return { status: 200, headers: {}, body: "" };
    });
    try {
      const result = await uploadVia(mcp, memoryWorkspace({})).executeUpload(
        {
          apiCallToolName: API_CALL_TOOL,
          target: "https://tus.test/files",
          fromFile: "outputs/missing.bin",
          uploadProtocol: "tus",
        },
        ctxBase("/nonexistent-host-directory"),
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected a refusal");
      expect(result.error).toContain("cannot read");
      expect(calls).toBe(0);
    } finally {
      await pair.close();
    }
  });

  it("fails an upload whose bytes run past the size the port listed", async () => {
    const stub = new S3StubServer();
    const { pair, mcp } = await makePair(async (args) => stub.handle(args));
    try {
      const port = memoryWorkspace({ "outputs/big.bin": bytes });
      // Listed at its size, served twice as long: a file growing under the upload.
      const growing = {
        ...port,
        read: async () => new Blob([bytes, bytes]).stream(),
      };
      const result = await uploadVia(mcp, growing).executeUpload(
        {
          apiCallToolName: API_CALL_TOOL,
          target: "https://s3.test/bucket/uploaded.bin",
          fromFile: "outputs/big.bin",
          uploadProtocol: "s3-multipart",
          partSizeBytes: 5 * 1024 * 1024,
        },
        ctxBase("/nonexistent-host-directory"),
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected a failure");
      expect(result.error).toContain("ran past");
    } finally {
      await pair.close();
    }
  });
});
