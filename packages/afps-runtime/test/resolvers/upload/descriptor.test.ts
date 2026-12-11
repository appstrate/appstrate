// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * `apiUploadToolDescriptor` announces `api_upload`: its name, description and input schema, for
 * every auth shape, pinned to fixed values.
 */

import { describe, expect, it } from "bun:test";
import { apiUploadToolDescriptor } from "../../../src/resolvers/upload/index.ts";

const DESCRIPTION =
  "Upload a workspace file (>5 MB friendly) to the \"@appstrate/google-drive\" integration's API over a chunked resumable protocol. Bytes flow through the credential-injecting proxy per chunk; the agent never holds credentials. Returns the upstream's final response (file ID, ETag, …) plus a SHA-256 of the bytes uploaded for verification. Pick the `uploadProtocol` the API speaks: `google-resumable` (Drive, Cloud Storage, YouTube, Photos), `s3-multipart` (S3 / R2 / MinIO / Backblaze B2), `tus` (Cloudflare Stream, Vimeo, tusd), `ms-resumable` (OneDrive, SharePoint, Graph).";

/** Every input property but `uploadProtocol`, whose `enum` is the auth's protocols. */
const PROPERTIES = {
  target: {
    anyOf: [
      { type: "string", pattern: "^[Hh][Tt][Tt][Pp][Ss]?:\\/\\/[^\\s/?#\\\\]+(?:[/?#].*)?$" },
      { type: "string", pattern: "^\\{\\{\\s*(\\w+)\\s*\\}\\}(?:[/?#].*)?$" },
    ],
    description:
      "Initial upload endpoint (Drive: `…?uploadType=resumable`; S3: object URL; tus: tus endpoint; MS: `…:/createUploadSession`). Must match the integration auth's `authorizedUris`.",
  },
  fromFile: { type: "string", description: "Workspace-relative path to the file to upload." },
  metadata: {
    type: "object",
    additionalProperties: true,
    description:
      "Per-protocol metadata. Drive: file metadata JSON (`{ name, parents, mimeType }`). S3: header overrides (`Content-Type`, `x-amz-meta-*`). tus: free-form key/value (encoded as `Upload-Metadata`). MS Graph: `{ item: { ... } }` envelope.",
  },
  sourceMimeType: {
    type: "string",
    description:
      "MIME type of the SOURCE bytes being uploaded — sent as `X-Upload-Content-Type`. Distinct from `metadata.mimeType`, which is the DESIRED (target) file type. For a Google Drive conversion, set `sourceMimeType` to the upload's real type (e.g. `text/markdown`, `text/html`, `text/csv`) AND `metadata.mimeType` to the Google-native target (e.g. `application/vnd.google-apps.document`); Drive then converts. Omit it to upload the bytes verbatim (no conversion).",
  },
  partSizeBytes: {
    type: "integer",
    minimum: 1,
    description:
      "Chunk size in bytes. Defaults are protocol-tuned (Google: 8 MiB; S3: 5 MiB; tus: 4 MiB; MS: 5 MiB). Constraints: Google 256-KiB aligned; S3 ≥5 MiB except the last; MS ≤60 MiB and 320-KiB aligned.",
  },
};

const UPLOAD_PROTOCOL = {
  type: "string",
  description:
    'Wire protocol the upstream API speaks. The integration manifest\'s `_meta["dev.appstrate/api"].auths.{key}.upload_protocols` gates which protocols are legal here.',
};

/** The descriptor for the companion `name` of an auth offering `protocols`. */
function expected(name: string, protocols: string[]) {
  return {
    name,
    description: DESCRIPTION,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["target", "fromFile", "uploadProtocol"],
      properties: {
        target: PROPERTIES.target,
        fromFile: PROPERTIES.fromFile,
        uploadProtocol: { ...UPLOAD_PROTOCOL, enum: protocols },
        metadata: PROPERTIES.metadata,
        sourceMimeType: PROPERTIES.sourceMimeType,
        partSizeBytes: PROPERTIES.partSizeBytes,
      },
    },
  };
}

function descriptorFor(auth: { toolName?: string; uploadProtocols?: unknown[] }) {
  const descriptor = apiUploadToolDescriptor({
    apiCallToolName: auth.toolName ?? "api_call",
    integrationId: "@appstrate/google-drive",
    uploadProtocols: auth.uploadProtocols,
  });
  // Through JSON, as the descriptor reaches a client: key order and absent members included.
  return descriptor === null ? null : JSON.parse(JSON.stringify(descriptor));
}

describe("apiUploadToolDescriptor", () => {
  it("single auth, one protocol", () => {
    expect(descriptorFor({ uploadProtocols: ["google-resumable"] })).toEqual(
      expected("api_upload", ["google-resumable"]),
    );
  });

  it("multi-auth, several protocols: the companion named by the api_call's token", () => {
    expect(
      descriptorFor({
        toolName: "api_call__primary",
        uploadProtocols: ["s3-multipart", "tus", "ms-resumable"],
      }),
    ).toEqual(expected("api_upload__primary", ["s3-multipart", "tus", "ms-resumable"]));
  });

  it("drops empty and non-string protocols", () => {
    expect(descriptorFor({ uploadProtocols: ["", "tus", 7, null] })).toEqual(
      expected("api_upload", ["tus"]),
    );
  });

  it("announces nothing with no protocol, or none declared", () => {
    expect(descriptorFor({ uploadProtocols: [] })).toBeNull();
    expect(descriptorFor({})).toBeNull();
  });

  it("keeps the key order a client sees", () => {
    const listed = descriptorFor({ uploadProtocols: ["tus"] });
    expect(Object.keys(listed)).toEqual(["name", "description", "inputSchema"]);
    expect(Object.keys(listed.inputSchema.properties)).toEqual([
      "target",
      "fromFile",
      "uploadProtocol",
      "metadata",
      "sourceMimeType",
      "partSizeBytes",
    ]);
  });
});
