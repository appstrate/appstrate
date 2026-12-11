// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The `api_upload` tool as a model sees it: its name, description and input
 * schema, one definition for every server that offers it (the sidecar, which
 * only advertises it, and a loop outside its workspace, which runs it).
 */

import { apiUploadToolNameFor } from "@appstrate/afps-shared/api-tool-naming";
import { apiCallTargetJsonSchema } from "../http-call-core.ts";

/** What a server announces for `api_upload`; a server adds its own `_meta`. */
export interface ApiUploadToolDescriptor {
  /** Unprefixed: `api_upload`, or `api_upload__{authToken}` beside `api_call__{authToken}`. */
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    additionalProperties: false;
    required: string[];
    properties: Record<string, unknown>;
  };
}

/**
 * The `api_upload` companion of the `api_call` tool named `apiCallToolName`
 * for `integrationId`, or `null` when the auth declares no upload protocol
 * (`uploadProtocols` keeps its non-empty strings, in order: they become the
 * schema's `uploadProtocol` enum).
 */
export function apiUploadToolDescriptor(opts: {
  apiCallToolName: string;
  integrationId: string;
  uploadProtocols: readonly unknown[] | undefined;
}): ApiUploadToolDescriptor | null {
  const protocols = (opts.uploadProtocols ?? []).filter(
    (p): p is string => typeof p === "string" && p.length > 0,
  );
  if (protocols.length === 0) return null;
  return {
    name: apiUploadToolNameFor(opts.apiCallToolName),
    description:
      `Upload a workspace file (>5 MB friendly) to the "${opts.integrationId}" integration's ` +
      "API over a chunked resumable protocol. Bytes flow through the credential-injecting " +
      "proxy per chunk; the agent never holds credentials. Returns the upstream's final " +
      "response (file ID, ETag, …) plus a SHA-256 of the bytes uploaded for verification. " +
      "Pick the `uploadProtocol` the API speaks: " +
      "`google-resumable` (Drive, Cloud Storage, YouTube, Photos), " +
      "`s3-multipart` (S3 / R2 / MinIO / Backblaze B2), " +
      "`tus` (Cloudflare Stream, Vimeo, tusd), " +
      "`ms-resumable` (OneDrive, SharePoint, Graph).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["target", "fromFile", "uploadProtocol"],
      properties: {
        target: {
          ...apiCallTargetJsonSchema,
          description:
            "Initial upload endpoint (Drive: `…?uploadType=resumable`; S3: object URL; " +
            "tus: tus endpoint; MS: `…:/createUploadSession`). Must match the integration " +
            "auth's `authorizedUris`.",
        },
        fromFile: {
          type: "string",
          description: "Workspace-relative path to the file to upload.",
        },
        uploadProtocol: {
          type: "string",
          enum: protocols,
          description:
            "Wire protocol the upstream API speaks. The integration manifest's " +
            '`_meta["dev.appstrate/api"].auths.{key}.upload_protocols` gates which ' +
            "protocols are legal here.",
        },
        metadata: {
          type: "object",
          additionalProperties: true,
          description:
            "Per-protocol metadata. Drive: file metadata JSON (`{ name, parents, mimeType }`). " +
            "S3: header overrides (`Content-Type`, `x-amz-meta-*`). " +
            "tus: free-form key/value (encoded as `Upload-Metadata`). " +
            "MS Graph: `{ item: { ... } }` envelope.",
        },
        sourceMimeType: {
          type: "string",
          description:
            "MIME type of the SOURCE bytes being uploaded — sent as `X-Upload-Content-Type`. " +
            "Distinct from `metadata.mimeType`, which is the DESIRED (target) file type. " +
            "For a Google Drive conversion, set `sourceMimeType` to the upload's real type " +
            "(e.g. `text/markdown`, `text/html`, `text/csv`) AND `metadata.mimeType` to the " +
            "Google-native target (e.g. `application/vnd.google-apps.document`); Drive then " +
            "converts. Omit it to upload the bytes verbatim (no conversion).",
        },
        partSizeBytes: {
          type: "integer",
          minimum: 1,
          description:
            "Chunk size in bytes. Defaults are protocol-tuned (Google: 8 MiB; S3: 5 MiB; " +
            "tus: 4 MiB; MS: 5 MiB). Constraints: Google 256-KiB aligned; S3 ≥5 MiB except " +
            "the last; MS ≤60 MiB and 320-KiB aligned.",
        },
      },
    },
  };
}
