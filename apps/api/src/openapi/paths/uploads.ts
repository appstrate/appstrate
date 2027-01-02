// SPDX-License-Identifier: Apache-2.0

import { STD_RESPONSE_HEADERS, REQUEST_ID_ONLY_HEADERS } from "../headers.ts";

export const uploadsPaths = {
  "/api/uploads": {
    post: {
      operationId: "createUpload",
      tags: ["Uploads"],
      summary: "Create a direct-upload descriptor",
      description:
        "Reserves an upload and returns a signed URL that takes the file. To give a file to an agent:\n\n" +
        "1. Call this operation with the file's `name`, its exact `size` in bytes and its `mime`. The answer carries a `uri`, a signed `url` and the `headers` to send.\n" +
        "2. `PUT` the raw bytes to `url` (not multipart), with exactly those `headers`. The body must be `size` bytes long.\n" +
        "3. Call `runAgent` with `uri` as the value of the file field, or in `message.files` for an agent whose message takes attachments.\n\n" +
        "A small file (up to 4 MiB decoded) can skip this: put it in the `runAgent` input as `data:<mime>;name=<filename>;base64,<payload>`.\n\n" +
        "**Checks.** When the run starts, the number of bytes must equal `size`, and the content of a binary type must match `mime`.\n\n" +
        "**One `PUT`.** Once a file is stored, a second `PUT` cannot replace it, whichever storage mode the URL points at. If the first run to use the file refuses it, the file is discarded and the URL takes it again until it expires.\n\n" +
        "**How long it lasts.** An upload no run has used expires with its signed URL. Once used, its `uri` can serve again for `UPLOAD_RETENTION_HOURS` (24 hours by default) after the first use, to run the agent on the same file without sending it again.\n\n" +
        "Rate limit: 20 requests per minute. An API key or a token needs the `agents:run` scope.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["name", "size", "mime"],
              properties: {
                name: {
                  type: "string",
                  minLength: 1,
                  maxLength: 255,
                  description: "Client-supplied filename. Path separators are stripped.",
                },
                size: {
                  type: "integer",
                  minimum: 1,
                  maximum: 104857600,
                  description: "Expected payload size in bytes (max 100 MB).",
                },
                mime: {
                  type: "string",
                  minLength: 1,
                  maxLength: 255,
                  description:
                    "Declared MIME. Verified via magic-byte sniffing on consume for binary types.",
                },
                sha256: {
                  type: "string",
                  pattern: "^[0-9a-fA-F]{64}$",
                  description:
                    "Optional client integrity claim: lowercase-hex SHA-256 of the payload. When " +
                    "provided it is enforced server-side — direct-presign S3 mode binds a signed " +
                    "`x-amz-checksum-sha256` header the client MUST echo (returned in `headers`), " +
                    "the proxy sink re-hashes the streamed bytes, and consume re-checks it — a " +
                    "mismatch is rejected (400 `checksum_mismatch`).",
                },
              },
              additionalProperties: false,
            },
            example: { name: "invoice.pdf", size: 24576, mime: "application/pdf" },
          },
        },
      },
      responses: {
        "201": {
          description: "Upload descriptor created.",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                // Mirrors CreateUploadResponse (services/uploads.ts) — every
                // field is always serialized.
                required: ["object", "id", "uri", "url", "method", "headers", "expiresAt"],
                properties: {
                  object: { type: "string", enum: ["upload"] },
                  id: { type: "string" },
                  uri: {
                    type: "string",
                    description:
                      "Reference to embed in the agent's file-typed input field on `runAgent`, or in its " +
                      "`message.files` (e.g. `upload://upl_xxx`).",
                  },
                  url: {
                    type: "string",
                    format: "uri",
                    description:
                      "Signed PUT URL. Points at the platform's proxy sink on the app domain " +
                      "(filesystem storage, or S3 in proxy mode), or directly at S3/MinIO when " +
                      "`S3_PUBLIC_ENDPOINT` is configured. PUT the raw binary body to it before " +
                      "the upload expires.",
                  },
                  method: { type: "string", enum: ["PUT"] },
                  headers: {
                    type: "object",
                    additionalProperties: { type: "string" },
                    description:
                      "The complete set of headers the client MUST send verbatim on the PUT " +
                      "request. Direct-presign S3 mode includes `If-None-Match: *` so the first " +
                      "successful write is immutable, plus `Content-Length` bound to the " +
                      "declared `size`; when `sha256` was supplied it also includes the signed " +
                      "`x-amz-checksum-sha256` value.",
                  },
                  expiresAt: { type: "string", format: "date-time" },
                },
              },
              example: {
                object: "upload",
                id: "upl_3f9c2a7b5d14",
                uri: "upload://upl_3f9c2a7b5d14",
                url: "https://app.example.com/api/uploads/_content?token=eyJrIjoi...",
                method: "PUT",
                headers: { "Content-Type": "application/pdf" },
                expiresAt: "2026-04-14T12:15:00Z",
              },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        // Both back-pressure codes below are the ones a client actually
        // branches on to decide "retry later" vs "give up", so they are named
        // here rather than folded into the generic Forbidden/RateLimited.
        "403": {
          description:
            'Authorization denied, OR — with `code: "storage_limit_exceeded"` — the ' +
            "organization's staging budget (`UPLOAD_STAGING_MAX_BYTES_PER_ORG`, summed over " +
            "unconsumed, unexpired uploads plus the declared `size`) would be exceeded. " +
            "Retrying is pointless until uploads are consumed or expire, or the quota is raised.",
          headers: REQUEST_ID_ONLY_HEADERS,
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
              example: {
                type: "about:blank",
                title: "Storage Limit Exceeded",
                status: 403,
                detail: "Organization staging limit (5368709120 bytes) would be exceeded",
                code: "storage_limit_exceeded",
                request_id: "req_abc123",
              },
            },
          },
        },
        "429": {
          description:
            'Rate limited (`code: "rate_limited"`, 20/min), OR — with ' +
            '`code: "upload_staging_limit_exceeded"` — the acting principal already holds ' +
            "`UPLOAD_MAX_ACTIVE_PER_ACTOR` active staged uploads. Back-pressure, not an authz " +
            "denial: retry after consuming an upload or letting one expire.",
          headers: {
            ...REQUEST_ID_ONLY_HEADERS,
            RateLimit: { $ref: "#/components/headers/RateLimit" },
            "RateLimit-Policy": { $ref: "#/components/headers/RateLimitPolicy" },
          },
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
              example: {
                type: "about:blank",
                title: "Upload Staging Limit Exceeded",
                status: 429,
                detail:
                  "Too many active staged uploads (max 20); consume or let existing uploads " +
                  "expire before staging more",
                code: "upload_staging_limit_exceeded",
                request_id: "req_abc123",
              },
            },
          },
        },
      },
    },
  },
  "/api/uploads/_content": {
    put: {
      operationId: "writeUploadContent",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Uploads"],
      summary: "Write upload bytes (proxy sink)",
      description:
        "Receives the bytes of an upload, when the storage does not take them directly. `createUpload` returns the URL to call, signed: its `token` replaces any other credential.\n\n" +
        "The body must be exactly the declared size, and match the declared `sha256` when there is one. A longer body is refused as it arrives. A shorter or different one is refused and discarded, and the same URL can then be used again. The URL stops working at its expiry, even during a transfer.\n\n" +
        "Once a file is stored, another `PUT` is a `409 upload_already_written`.\n\n" +
        "When the object storage has a public endpoint (`S3_PUBLIC_ENDPOINT`), the signed URL points straight at it and this operation is not used.\n\n" +
        "Rate limit: 60 requests per minute and per IP address.",
      security: [],
      parameters: [
        {
          name: "token",
          in: "query",
          required: true,
          schema: { type: "string" },
          description: "HMAC-signed upload token (opaque base64url.base64url).",
        },
      ],
      requestBody: {
        required: true,
        content: {
          "application/octet-stream": {
            schema: { type: "string", format: "binary" },
          },
        },
      },
      responses: {
        "204": {
          description: "Bytes accepted.",
          headers: REQUEST_ID_ONLY_HEADERS,
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "409": {
          description: "Upload content already written for this token.",
          headers: REQUEST_ID_ONLY_HEADERS,
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
} as const;
