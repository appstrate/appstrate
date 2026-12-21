// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Spill embedded MCP resources to workspace files.
 *
 * MCP servers return file payloads as embedded `resource` content blocks
 * (`{ type: "resource", resource: { uri, text | blob, mimeType? } }`) — the
 * MCP-native way to say "here is a file with this URI". GitHub MCP's
 * `get_file_contents`, Gmail MCP attachments, etc. all use it.
 *
 * Without this step, {@link callToolResultToPi} flattens those blocks to
 * inline text (`[resource <uri>\n<text>]`), which has two failure modes:
 *
 *   1. **Slow round-trip** — the full file lands in the LLM context, so the
 *      only way for the agent to upload it (e.g. `{ns}__api_upload`, which
 *      takes a workspace `fromFile`) is to re-emit the entire content into a
 *      `write` call, token by token. A 10 KB file ≈ a minute of generation.
 *   2. **Binary data loss** — a `blob` resource carries no `text`, so the
 *      inline renderer drops the bytes entirely. Binary downloads (images,
 *      PDFs, archives) silently become empty `[resource <uri>]` pointers.
 *
 * Spilling materialises each resource into a workspace file and replaces the
 * inline block with a short pointer the LLM can pass straight to `fromFile`.
 * This mirrors the `api_call` `responseMode.toFile` behaviour, but
 * generalised to every MCP server that returns resources.
 *
 * Always spills (no size threshold): the whole point is to keep file bytes
 * out of the LLM context, so even small resources are written out.
 *
 * `image` blocks are written too, so the agent can reuse the exact bytes
 * through its tools (`fromFile`, commit, convert). The block stays inline iff
 * the sniffer Pi's `read` tool uses recognises the bytes (PNG, JPEG, GIF, WebP,
 * BMP; not animated PNG); the file is then named, and the block labelled, by
 * the sniffed mime. Anything else — including TIFF, ICO and APNG, which Pi's
 * tool-result normalizer might have converted — is pointer-only, on purpose:
 * inline and `read` follow one rule, and a format the provider rejects fails
 * the whole conversation. No resizing here: Pi downsizes tool-result images
 * itself (`normalizeToolResultImages`). Like binary `api_call` bodies, every
 * image is written with no cap, so screenshot-heavy tools grow `resources/`
 * on the workspace tmpfs.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resourceReadWithinLimits } from "@appstrate/core/mcp-result";
import { extensionForMime } from "@appstrate/core/naming";
import type { CallToolResult } from "@appstrate/mcp-transport";
import { loadPiCodingAgentSdk } from "./pi-sdk.ts";
import type { RuntimeEventEmitter } from "./runtime-event.ts";
import { localWorkspacePort, type WorkspacePort } from "./workspace-port.ts";

/** Workspace-relative directory spilled resources land in. */
const SPILL_DIR = "resources";

export interface ResourceSpillOptions {
  signal?: AbortSignal;
  /**
   * The workspace spilled files are written under `resources/`: a port, or the
   * directory of this machine it stands for.
   */
  workspace: string | WorkspacePort;
  /** Prefix of `resources/`: the run's placement root (`placeRunFiles`); empty when omitted. */
  root?: string;
  /** Tool call id — namespaces the spilled filename to avoid cross-call collisions. */
  toolCallId: string;
  /** Telemetry sink — emits `resource.spilled` per materialised file. */
  emit: RuntimeEventEmitter;
  /** Run id stamped on the emitted event. */
  runId: string;
  /**
   * Fetcher for `resource_link` blocks (URI-only, bytes live in the sidecar
   * blob store — e.g. `{ns}__api_call` spilling a response > 32 KB). When
   * provided, each link is resolved via MCP `resources/read` and spilled to a
   * file just like an embedded resource, so the agent can grep / head / tail /
   * read-with-offset it instead of receiving an unreadable `appstrate://` URI.
   */
  readResource: (uri: string) => Promise<{
    contents: Array<{ uri: string; mimeType?: string; text?: string; blob?: string }>;
  }>;
}

/** Per-call spill state: the options plus every workspace path already handed out. */
type SpillContext = ResourceSpillOptions & { port: WorkspacePort; taken: Set<string> }; // lowercased paths

type EmbeddedResource = {
  uri?: string;
  mimeType?: string;
  text?: string;
  blob?: string;
};

/**
 * Rewrite a `CallToolResult` so file payloads land in workspace files instead
 * of the LLM context:
 *
 *   - Embedded `resource` blocks (inline `text` / base64 `blob`) are always
 *     spilled.
 *   - `resource_link` blocks (URI only) are read through their emitting MCP client before spilling.
 *   - `image` blocks (base64 `data`) are always spilled; the block stays
 *     inline, with Pi's sniffed mime, only when Pi recognises the format.
 *
 * Each spilled resource is replaced by a short `text` pointer naming the
 * workspace file (with a mime-derived extension so `jq` / `grep` work), so the
 * agent uses its native filesystem tools (read with offset, grep, head/tail)
 * on it; a spilled image is followed by that pointer.
 *
 * Never throws: a fetch/write failure falls back to leaving the original block
 * in place so {@link callToolResultToPi} renders it as before.
 */
export async function spillResourcesToWorkspace(
  result: CallToolResult,
  opts: ResourceSpillOptions,
): Promise<CallToolResult> {
  const blocks = result.content;
  if (
    !Array.isArray(blocks) ||
    !blocks.some((c) => c.type === "resource" || c.type === "image" || c.type === "resource_link")
  ) {
    return result;
  }

  const port =
    typeof opts.workspace === "string" ? localWorkspacePort(opts.workspace) : opts.workspace;
  const ctx: SpillContext = { ...opts, port, taken: new Set() };
  const out: CallToolResult["content"] = [];
  let index = 0;
  for (const block of blocks) {
    // Image — spill the bytes; keep the block inline when Pi can show it.
    if (block.type === "image") {
      const bytes = resourceBytes({ blob: block.data });
      if (!bytes) {
        out.push(block);
        continue;
      }
      // Mislabelled bytes: the file takes the extension of what they really are.
      const sniffed = await sniffImageMime(bytes);
      const named =
        sniffed && extensionForMime(sniffed) !== extensionForMime(block.mimeType)
          ? sniffed
          : block.mimeType;
      const written = await writeSpill(ensureExtension(`image-${index}`, named), bytes, ctx);
      if (!written) {
        out.push(block);
        continue;
      }
      index++;
      const rel = written.rel;
      emitSpilled(undefined, rel, bytes, ctx);
      if (sniffed) out.push({ ...block, mimeType: sniffed });
      const text = sniffed
        ? pointerText("image", rel, bytes, sniffed, { readHint: "read it to view it again" })
        : pointerText("image", rel, bytes, block.mimeType, {
            note: " — this image format can't be shown inline",
          });
      out.push({ type: "text", text });
      continue;
    }
    // Embedded resource — content is inline.
    if (block.type === "resource") {
      const inner = block.resource as EmbeddedResource;
      const bytes = resourceBytes(inner);
      const replaced = bytes ? await writeAndPointer(inner, bytes, index, ctx) : null;
      if (replaced) index++;
      out.push(replaced ?? block);
      continue;
    }
    // Resource link — URI only; fetch the bytes via resources/read, then spill.
    if (block.type === "resource_link") {
      let contents: EmbeddedResource[];
      try {
        opts.signal?.throwIfAborted();
        const read = await opts.readResource(block.uri);
        opts.signal?.throwIfAborted();
        contents = read.contents;
      } catch {
        opts.signal?.throwIfAborted();
        out.push(block);
        continue;
      }
      if (!contents.length || !resourceReadWithinLimits(contents)) {
        out.push(block);
        continue;
      }
      // A read can return several texts or binaries, including chunks with the same URI.
      // Keep the original link once if any item could not be materialized.
      let incomplete = false;
      for (const item of contents) {
        opts.signal?.throwIfAborted();
        const inner = { ...item, mimeType: item.mimeType ?? block.mimeType };
        const bytes = resourceBytes(inner);
        const pointer = bytes ? await writeAndPointer(inner, bytes, index, ctx) : null;
        if (pointer) {
          out.push(pointer);
          index++;
        } else {
          incomplete = true;
        }
      }
      if (incomplete) out.push(block);
      continue;
    }
    out.push(block);
  }

  return { ...result, content: out };
}

/**
 * Write `bytes` to a workspace file derived from the resource URI + mime type
 * and return the `text` pointer block that replaces it. Returns `null` on any
 * write failure so the caller keeps the original block.
 */
async function writeAndPointer(
  inner: EmbeddedResource,
  bytes: Uint8Array,
  index: number,
  ctx: SpillContext,
): Promise<{ type: "text"; text: string } | null> {
  const base = ensureExtension(basenameFromUri(inner.uri, index), inner.mimeType);
  const written = await writeSpill(base, bytes, ctx);
  if (!written) return null;
  emitSpilled(inner.uri, written.rel, bytes, ctx);
  let preview = "";
  if (typeof inner.text === "string") {
    const firstLine = inner.text.split("\n", 1)[0]!.slice(0, 120);
    if (firstLine) preview = ` — first line: ${JSON.stringify(firstLine)}`;
  }
  return {
    type: "text",
    text: pointerText(`resource ${inner.uri ?? "(no uri)"}`, written.rel, bytes, inner.mimeType, {
      note: preview,
    }),
  };
}

/**
 * Reserve the workspace-relative path of a spilled file,
 * `<root>resources/<toolCallId>-<base>`. Every block of a call gets its own path:
 * a name already handed out in this call (an image's `image-0.png` against a
 * resource's URI basename, two URIs with the same tail, a post-sniff rename)
 * becomes `<stem>-2.<ext>`, `-3`, … so no spilled file overwrites another.
 * Compared case-insensitively, since the workspace may sit on a
 * case-insensitive FS (macOS); names are ASCII-sanitised, so lowercasing is enough.
 */
function spillRel(base: string, ctx: SpillContext): string {
  const prefix = `${ctx.root ?? ""}${SPILL_DIR}/${sanitizeSegment(ctx.toolCallId)}-`;
  const ext = /\.[A-Za-z0-9]{1,8}$/.exec(base)?.[0] ?? "";
  const stem = base.slice(0, base.length - ext.length);
  let rel = `${prefix}${base}`;
  for (let n = 2; ctx.taken.has(rel.toLowerCase()); n++) rel = `${prefix}${stem}-${n}${ext}`;
  ctx.taken.add(rel.toLowerCase());
  return rel;
}

/**
 * Write `bytes` to {@link spillRel} through the workspace port. Returns the
 * workspace-relative path, or `null` on any failure.
 */
async function writeSpill(
  base: string,
  bytes: Uint8Array,
  ctx: SpillContext,
): Promise<{ rel: string } | null> {
  const rel = spillRel(base, ctx);
  try {
    await ctx.port.write(rel, bytes, ctx.signal ? { signal: ctx.signal } : {});
    return { rel };
  } catch {
    return null;
  }
}

/** Emit `resource.spilled` for a file at its final workspace path. */
function emitSpilled(
  uri: string | undefined,
  rel: string,
  bytes: Uint8Array,
  opts: ResourceSpillOptions,
): void {
  opts.emit({
    type: "resource.spilled",
    runId: opts.runId,
    toolCallId: opts.toolCallId,
    uri,
    path: rel,
    bytes: bytes.byteLength,
    timestamp: Date.now(),
  });
}

/** Bytes Pi's own image sniffer reads: the head of the file. */
const IMAGE_SNIFF_BYTES = 4100;

/**
 * Pi's own image sniffer on `bytes`; a sniff failure counts as unknown. Pi
 * sniffs a file, so the head is written to a private temporary file first:
 * the workspace may be on another machine.
 */
async function sniffImageMime(bytes: Uint8Array): Promise<string | null> {
  let dir: string | undefined;
  try {
    const { detectSupportedImageMimeTypeFromFile } = await loadPiCodingAgentSdk();
    dir = await mkdtemp(join(tmpdir(), "appstrate-sniff-"));
    const file = join(dir, "head");
    await writeFile(file, bytes.subarray(0, IMAGE_SNIFF_BYTES));
    return await detectSupportedImageMimeTypeFromFile(file);
  } catch {
    return null;
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Decode an embedded resource's payload to bytes, or `null` when it has none. */
function resourceBytes(inner: EmbeddedResource): Uint8Array | null {
  if (typeof inner.text === "string") {
    return new TextEncoder().encode(inner.text);
  }
  if (typeof inner.blob === "string") {
    try {
      return new Uint8Array(Buffer.from(inner.blob, "base64"));
    } catch {
      return null;
    }
  }
  return null;
}

/** Derive a safe filename from a resource URI, falling back to `resource-<n>`. */
function basenameFromUri(uri: string | undefined, index: number): string {
  if (typeof uri === "string" && uri.length > 0) {
    // Strip query/fragment, then take the last path segment.
    const noQuery = uri.split(/[?#]/, 1)[0]!;
    const last = noQuery.split("/").filter(Boolean).pop();
    if (last) {
      const safe = sanitizeSegment(decodeUriComponentSafe(last));
      if (safe && safe !== "_") return safe;
    }
  }
  return `resource-${index}`;
}

function decodeUriComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * Append a mime-derived extension when the basename has none, so the agent's
 * `jq` / `grep` / editor tooling recognises the file type. Blob URIs like
 * `appstrate://tool-output/{runId}/{ulid}` have an extensionless ULID
 * tail, so without this an `application/json` response would land as a bare
 * `<ulid>` file.
 */
function ensureExtension(name: string, mimeType?: string): string {
  if (/\.[A-Za-z0-9]{1,8}$/.test(name)) return name;
  // Shared MIME→extension table (`@appstrate/core/naming`) — the same one the
  // platform names unnamed inline inputs with, so a file keeps the same
  // extension whichever side of the run boundary named it. An unknown MIME
  // leaves the basename alone here (nothing better than no extension).
  const ext = extensionForMime(mimeType);
  return ext ? `${name}.${ext}` : name;
}

/** Collapse anything outside a conservative filename charset to `_`. */
function sanitizeSegment(s: string): string {
  return s
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^\.+/, "_")
    .slice(0, 128);
}

/** Build the LLM-facing pointer naming the spilled workspace file. */
function pointerText(
  subject: string,
  rel: string,
  bytes: Uint8Array,
  mimeType: string | undefined,
  { note = "", readHint = "read it directly" }: { note?: string; readHint?: string } = {},
): string {
  const parts = [`${bytes.byteLength} bytes`];
  if (mimeType) parts.push(mimeType);
  return (
    `[${subject} → saved to workspace file ${rel} (${parts.join(", ")})${note}. ` +
    `Pass ${rel} as fromFile to upload it, or ${readHint}.]`
  );
}
