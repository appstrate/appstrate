// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The `api_upload` engine: a chunked file upload over an integration's
 * existing `{ns}__api_call` tool.
 *
 * It runs on the side that holds the workspace, never on the credential
 * side: the chunking is client-side state and the file lives in the
 * workspace. Each chunk goes through the integration's `{ns}__api_call`,
 * which injects the credential, checks `authorized_uris` and returns the
 * upstream status and headers, so every byte still transits the
 * credential-injecting proxy.
 *
 * Lifecycle
 * ---------
 *   1. Size the file through the {@link UploadFileReader} (which decides
 *      which paths it serves), refuse an empty one or one over
 *      `MAX_STREAMED_BODY_SIZE`.
 *   2. Resolve the adapter from the protocol.
 *   3. `adapter.initSession(ctx)` — one `api_call`.
 *   4. Stream the file, slicing it into `partSizeBytes` chunks; for each,
 *      `adapter.uploadChunk(state, chunk, ctx)`.
 *   5. `adapter.finalize(state, ctx)` — a no-op returning the captured
 *      response where the last chunk's response IS the final one; S3 issues
 *      `CompleteMultipartUpload`.
 *   6. On any error or abort, `adapter.abort(state, ctx)` runs best-effort to
 *      free upstream resources.
 *
 * SHA-256 is computed incrementally over the bytes the adapter commits to
 * the wire (after `validatePartSize`'s clamp) and returned, so the agent and
 * post-upload audits can verify byte-equivalence.
 */

import { getErrorMessage } from "@appstrate/core/errors";
import { MAX_STREAMED_BODY_SIZE } from "../http-call-core.ts";
import {
  ADAPTERS,
  type AdapterContext,
  type AdapterApiCallRequest,
  type AdapterApiCallResponse,
  type ChunkInfo,
  type UploadAdapter,
  type UploadProtocol,
  type UploadResult,
} from "./adapters/index.ts";
import type { UploadFileReader } from "./files.ts";

/**
 * Time budget for best-effort `adapter.abort()` cleanup calls. The abort
 * fires after the caller's signal has been aborted (or after a thrown error),
 * so it cannot reuse that signal — the cleanup request would be rejected
 * before reaching upstream, leaving the upstream session pending. It gets its
 * own fresh signal with a bounded timeout instead.
 */
const ABORT_CLEANUP_TIMEOUT_MS = 5_000;

/** The agent's request, as the `api_upload` tool's input schema shapes it. */
export interface ApiUploadRequest {
  /** The `{ns}__api_call` tool each chunk is dispatched through. */
  apiCallToolName: string;
  /** Selector for a multi-connection integration, put on every dispatched chunk. */
  connection?: string;
  target: string;
  fromFile: string;
  uploadProtocol: UploadProtocol;
  metadata?: Record<string, unknown>;
  /** MIME type of the source bytes (→ `X-Upload-Content-Type`). Distinct
   *  from `metadata.mimeType`, which is the desired/target file type. */
  sourceMimeType?: string;
  partSizeBytes?: number;
}

/**
 * The result surfaced to the model: uniform across protocols — did it
 * succeed, what did the upstream say, and the hash for verification.
 */
export type ApiUploadResult =
  | {
      ok: true;
      protocol: UploadProtocol;
      /** Final upstream HTTP status. */
      status: number;
      /** Allowlisted final upstream response headers. */
      headers: Record<string, string>;
      /** Final upstream response body — protocol-specific. */
      body: string;
      /** SHA-256 (hex, lowercase) of the bytes uploaded. */
      sha256: string;
      /** Total bytes uploaded. */
      size: number;
      /** Number of chunks dispatched (= 1 for files smaller than partSizeBytes). */
      chunks: number;
    }
  | {
      ok: false;
      protocol: UploadProtocol;
      /** Last upstream HTTP status (0 when the proxy answered itself). */
      status: number;
      /** Last upstream response headers. */
      headers: Record<string, string>;
      /** Human-readable error. */
      error: string;
      /** Upstream response body, if the failure was a protocol-level error. */
      body?: string;
      /** Bytes successfully transmitted before failure. */
      bytesSent: number;
    };

/**
 * One `{ns}__api_call`, as the engine dispatches it. Tool-level errors are
 * returned as the upstream status, not thrown: the adapter decides whether a
 * status fails the upload. The signal is passed per call so the cleanup can
 * run on its own.
 */
export type ApiUploadCall = (
  req: AdapterApiCallRequest & { connection?: string },
  signal: AbortSignal,
) => Promise<AdapterApiCallResponse>;

export interface ApiUploadEngineDeps {
  /** Where `fromFile` is read. */
  files: UploadFileReader;
  /** How each chunk reaches the integration's `api_call`. */
  callApi: ApiUploadCall;
}

export interface ApiUploadEngine {
  executeUpload(req: ApiUploadRequest, ctx: { signal: AbortSignal }): Promise<ApiUploadResult>;
}

/** The engine over one workspace and one way to call `api_call`. */
export function createApiUploadEngine(deps: ApiUploadEngineDeps): ApiUploadEngine {
  const bindApiCall =
    (signal: AbortSignal, connection: string | undefined) =>
    (req: AdapterApiCallRequest): Promise<AdapterApiCallResponse> =>
      deps.callApi({ ...req, ...(connection !== undefined ? { connection } : {}) }, signal);

  /**
   * Fire `adapter.abort` against a fresh, time-bounded signal so the cleanup
   * request actually has a chance to reach upstream (Drive sessions live 7
   * days, S3 until a lifecycle policy, MS about a day). Fire-and-forget: the
   * failure path does not wait on a network round-trip, and the timeout caps
   * the orphaned promise's lifetime.
   */
  const fireAbort = (
    adapter: UploadAdapter,
    state: unknown,
    ctx: AdapterContext,
    connection: string | undefined,
  ): void => {
    if (state === undefined) return;
    const cleanupSignal = AbortSignal.timeout(ABORT_CLEANUP_TIMEOUT_MS);
    const cleanupCtx: AdapterContext = {
      ...ctx,
      apiCall: bindApiCall(cleanupSignal, connection),
      signal: cleanupSignal,
    };
    void adapter.abort(state, cleanupCtx).catch(() => {});
  };

  return {
    async executeUpload(req, ctx) {
      const refuse = (error: string): ApiUploadResult => ({
        ok: false,
        protocol: req.uploadProtocol,
        status: 0,
        headers: {},
        error,
        bytesSent: 0,
      });
      const adapter = ADAPTERS[req.uploadProtocol];
      if (!adapter) {
        return refuse(
          `Unknown upload protocol '${req.uploadProtocol}'. Known: ${Object.keys(ADAPTERS).join(", ")}.`,
        );
      }

      let totalBytes: number;
      try {
        ({ size: totalBytes } = await deps.files.stat(req.fromFile, ctx.signal));
      } catch (err) {
        return refuse(
          `api_upload: cannot read ${JSON.stringify(req.fromFile)}: ${getErrorMessage(err)}`,
        );
      }
      if (totalBytes === 0) {
        return refuse(
          `api_upload: file ${JSON.stringify(req.fromFile)} is empty — chunked uploads require ≥1 byte`,
        );
      }
      if (totalBytes > MAX_STREAMED_BODY_SIZE) {
        return refuse(
          `api_upload: file ${totalBytes} bytes exceeds the streaming ceiling of ${MAX_STREAMED_BODY_SIZE} bytes (${Math.round(MAX_STREAMED_BODY_SIZE / 1024 / 1024)} MB). This ceiling is compiled into the runtime — there is no setting that raises it. Split the payload into smaller files.`,
        );
      }

      let partSizeBytes: number;
      try {
        partSizeBytes = adapter.validatePartSize(
          req.partSizeBytes ?? adapter.defaultPartSizeBytes,
          totalBytes,
        );
      } catch (err) {
        return refuse(getErrorMessage(err));
      }

      const hasher = new Bun.CryptoHasher("sha256");
      // Bytes acknowledged by upstream — incremented only after a chunk call
      // returns. On a mid-flight failure it reports what upstream confirmed,
      // not the failing chunk already hashed.
      let bytesAcked = 0;

      const adapterCtx: AdapterContext = {
        apiCallToolName: req.apiCallToolName,
        target: req.target,
        totalBytes,
        metadata: req.metadata ?? {},
        sourceMimeType: req.sourceMimeType,
        partSizeBytes,
        apiCall: bindApiCall(ctx.signal, req.connection),
        signal: ctx.signal,
        hashUpdate: (bytes) => {
          hasher.update(bytes);
        },
      };

      // Phase 1: init session.
      let state;
      try {
        throwIfAborted(ctx.signal);
        state = await adapter.initSession(adapterCtx);
      } catch (err) {
        return failure(adapter, err, 0);
      }

      // Phase 2: chunked upload. An abort or a thrown error inside the loop
      // still runs the adapter's best-effort `abort(state)`.
      let chunkIndex = 0;
      try {
        const stream = await deps.files.read(req.fromFile, {
          signal: ctx.signal,
          maxBytes: totalBytes,
        });
        // `getReader()` may resolve to the `node:stream/web` declaration, which
        // lacks Bun's `readMany` (unused here): bridge the lib variants.
        const reader = stream.getReader() as ReadableStreamDefaultReader<Uint8Array>;
        try {
          for await (const chunk of chunkBytes(reader, partSizeBytes, totalBytes)) {
            throwIfAborted(ctx.signal);
            state = await adapter.uploadChunk(state, chunk, adapterCtx);
            chunkIndex = chunk.index + 1;
            bytesAcked += chunk.bytes.byteLength;
          }
        } finally {
          // `cancel()` closes the source and releases the lock; a no-op once done.
          try {
            await reader.cancel();
          } catch {
            /* ignore */
          }
        }
      } catch (err) {
        fireAbort(adapter, state, adapterCtx, req.connection);
        return failure(adapter, err, bytesAcked);
      }

      // Phase 3: finalise.
      let finalResult: UploadResult;
      try {
        throwIfAborted(ctx.signal);
        finalResult = await adapter.finalize(state, adapterCtx);
      } catch (err) {
        fireAbort(adapter, state, adapterCtx, req.connection);
        return failure(adapter, err, bytesAcked);
      }

      if (!finalResult.ok) {
        return {
          ok: false,
          protocol: adapter.protocol,
          status: finalResult.status,
          headers: finalResult.headers,
          error: finalResult.message,
          ...(finalResult.body !== undefined ? { body: finalResult.body } : {}),
          bytesSent: bytesAcked,
        };
      }

      return {
        ok: true,
        protocol: adapter.protocol,
        status: finalResult.status,
        headers: finalResult.headers,
        body: finalResult.body,
        sha256: hasher.digest("hex"),
        size: bytesAcked,
        chunks: chunkIndex,
      };
    },
  };
}

/**
 * Fixed-size byte chunks read from `reader`, buffered across read
 * boundaries so a 4 MiB chunk is emitted however the source paginates.
 *
 * The final chunk may be shorter than `partSizeBytes` and carries
 * `final: true`. The bytes emitted MUST total `totalBytes`: a source that
 * ends early (file truncated mid-upload) or runs long throws, so the adapter
 * never sees a malformed stream and an untrusted source is never buffered
 * past the size it announced.
 */
async function* chunkBytes(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  partSizeBytes: number,
  totalBytes: number,
): AsyncIterable<ChunkInfo> {
  // One chunk buffer filled sequentially: each source read is copied in once.
  // After a full chunk is yielded a fresh buffer is allocated, since the
  // adapter may retain the bytes (base64 encoder, parts list, hasher).
  let work = new Uint8Array(partSizeBytes);
  let workLen = 0;
  let offset = 0;
  let chunkIndex = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    if (offset + workLen + value.byteLength > totalBytes) {
      throw new Error(
        `api_upload: stream ran past ${totalBytes} bytes. File may have been modified mid-upload.`,
      );
    }
    let pos = 0;
    while (pos < value.byteLength) {
      const take = Math.min(value.byteLength - pos, partSizeBytes - workLen);
      work.set(value.subarray(pos, pos + take), workLen);
      workLen += take;
      pos += take;
      if (workLen === partSizeBytes) {
        // `final` comes from byte arithmetic against the announced size, not
        // from `done`, which typically arrives a read later.
        yield {
          index: chunkIndex,
          start: offset,
          end: offset + partSizeBytes - 1,
          bytes: work,
          final: offset + partSizeBytes === totalBytes,
        };
        chunkIndex += 1;
        offset += partSizeBytes;
        work = new Uint8Array(partSizeBytes);
        workLen = 0;
      }
    }
  }
  if (workLen > 0) {
    yield {
      index: chunkIndex,
      start: offset,
      end: offset + workLen - 1,
      bytes: work.subarray(0, workLen),
      final: true,
    };
    offset += workLen;
  }
  if (offset !== totalBytes) {
    throw new Error(
      `api_upload: stream ended at byte ${offset}, expected ${totalBytes}. File may have been truncated mid-upload.`,
    );
  }
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
  }
}

function failure(adapter: UploadAdapter, err: unknown, bytesSent: number): ApiUploadResult {
  // Adapter errors carry structured upstream context when they came from a
  // non-2xx upstream — surface it to the agent.
  const e = err as {
    status?: number;
    headers?: Record<string, string>;
    body?: string;
    message?: string;
  };
  return {
    ok: false,
    protocol: adapter.protocol,
    status: typeof e.status === "number" ? e.status : 0,
    headers: e.headers && typeof e.headers === "object" ? e.headers : {},
    error: e.message ?? getErrorMessage(err),
    ...(e.body !== undefined ? { body: e.body } : {}),
    bytesSent,
  };
}
