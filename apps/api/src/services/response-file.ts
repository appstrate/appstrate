// SPDX-License-Identifier: Apache-2.0

/** An upstream's answer read as one file for a model (`read_as_file`), wherever the call came from. */

import { RESOURCE_BLOB_MAX_BYTES, type CallToolResult } from "@appstrate/mcp-transport";
import { isRasterImageMime, isTextShapedContentType, normalizeMime } from "@appstrate/core/mime";

/** What `read_as_file` does, as each `api_call` that takes it describes it. */
export const READ_AS_FILE_DESCRIPTION =
  "Read one complete file from a single GET into this tool call. Supports PDF, images and text. " +
  "No Appstrate file is created. Omit for ordinary API responses.";

type EmbeddedFile = Extract<CallToolResult["content"][number], { type: "resource" }>;

/** The answer as an embedded resource. Only a complete successful one can become a file. */
export function responseFile(response: {
  status: number;
  /** The upstream's `Content-Type`, its parameters included. */
  contentType: string;
  bytes: Uint8Array;
  truncated: boolean;
}): { file: EmbeddedFile } | { error: string } {
  const { status, contentType, bytes, truncated } = response;
  if (status < 200 || status >= 300) return { error: "upstream_file_unavailable" };
  if (status === 206 || truncated || bytes.byteLength > RESOURCE_BLOB_MAX_BYTES)
    return { error: "incomplete_file" };
  if (!bytes.byteLength) return { error: "empty_file" };
  const mimeType = normalizeMime(contentType);
  const uri = `urn:uuid:${crypto.randomUUID()}`;
  if (isTextShapedContentType(mimeType)) {
    // The declared charset decodes the body (UTF-8 when none): an unknown label, or bytes it cannot
    // decode, are refused rather than corrupted.
    const charset = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(contentType)?.[1] ?? "utf-8";
    try {
      // Any WHATWG label: the constructor throws on one it does not know, caught below.
      const label = charset as ConstructorParameters<typeof TextDecoder>[0];
      const text = new TextDecoder(label, { fatal: true }).decode(bytes);
      return { file: { type: "resource", resource: { uri, mimeType, text } } };
    } catch {
      return { error: "unsupported_file_type" };
    }
  }
  if (mimeType !== "application/pdf" && !isRasterImageMime(mimeType))
    return { error: "unsupported_file_type" };
  const blob = Buffer.from(bytes).toString("base64");
  return { file: { type: "resource", resource: { uri, mimeType, blob } } };
}
