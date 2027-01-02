// SPDX-License-Identifier: Apache-2.0

import { filePurposeValues } from "@appstrate/db/schema";
import { STD_RESPONSE_HEADERS, REQUEST_ID_ONLY_HEADERS } from "../headers.ts";
import { FILE_BY_ID_READ, FILE_BY_ID_REACH, ORG_READ_REACH } from "../parameters.ts";

// Shared File object schema (mirrors FileDto in services/files.ts).
// Field casing follows CASING_CONVENTIONS.md carve-out 4b: `spaceId`, `runId`,
// `packageId`, `createdAt`, `expiresAt` are on the universal DB-convention list
// (camelCase everywhere); `chat_session_id` is NOT on it, so it stays a
// snake_case domain field.
const fileSchema = {
  type: "object",
  required: [
    "object",
    "id",
    "uri",
    "purpose",
    "spaceId",
    "runId",
    "chat_session_id",
    "packageId",
    "agent_name",
    "name",
    "mime",
    "size",
    "capabilities",
    "preview_kind",
    "expiresAt",
    "createdAt",
  ],
  properties: {
    object: { type: "string", enum: ["file"] },
    id: { type: "string", description: "Opaque file id (`file_…`)." },
    uri: {
      type: "string",
      description:
        "Stable `appfile://file_…` reference — pass in a run's file input field, in its `message.files`, or in the `context_files` of an inline run.",
    },
    purpose: { type: "string", enum: [...filePurposeValues] },
    spaceId: { type: "string" },
    runId: { type: ["string", "null"], description: "Run container, or null." },
    chat_session_id: { type: ["string", "null"], description: "Chat-session container, or null." },
    packageId: { type: ["string", "null"], description: "Producing agent package id, or null." },
    agent_name: {
      type: ["string", "null"],
      description:
        "The agent of the run that produced the file, as copied on that run at launch (an inline " +
        "run's own name included). Null for a `user_upload`, whether a run or a chat session " +
        "holds it, and once the run is gone.",
    },
    name: {
      type: "string",
      description:
        'Display name. Degrades to the generic `"file"` when the caller lacks the `metadata` ' +
        "capability (a non-creator run reader of a `user_upload`) — the real filename is withheld.",
    },
    mime: {
      type: "string",
      description:
        "MIME type. Degrades to `application/octet-stream` when the caller lacks the `metadata` " +
        "capability.",
    },
    size: { type: "integer", description: "Size in bytes." },
    sha256: {
      type: "string",
      description:
        "SHA-256 of the bytes (hex). OMITTED (absent) when the caller lacks the `metadata` " +
        "capability, so a private upload's content hash is never disclosed to a non-creator.",
    },
    capabilities: {
      type: "object",
      description: "What the caller may do with this file. Present on every row.",
      required: ["metadata", "download", "preview", "keep", "delete"],
      properties: {
        metadata: {
          type: "boolean",
          description:
            "The caller may see the real name, mime and sha256. When false the row serves an " +
            "opaque reference (generic name + mime, no sha256).",
        },
        download: {
          type: "boolean",
          description:
            "The caller may fetch the bytes (`/content`): an agent output is downloadable by " +
            "anyone who can read its container; a user upload only by its creator.",
        },
        preview: {
          type: "boolean",
          description:
            "The caller may render an in-browser preview (download + a previewable mime, see " +
            "`preview_kind`). The signed `preview_url` is minted only on the single-file GET.",
        },
        keep: { type: "boolean", description: "The caller may pin/clear the retention deadline." },
        delete: { type: "boolean", description: "The caller may delete the file." },
      },
    },
    preview_kind: {
      type: ["string", "null"],
      enum: ["html", "image", "pdf", "text", null],
      description:
        "How this file previews, or null when not previewable: `html` (sandboxed iframe, " +
        "active content), `image` (inline `<img>`), `pdf` (native-viewer iframe), `text` " +
        "(plaintext). Present on every row.",
    },
    expiresAt: {
      type: ["string", "null"],
      format: "date-time",
      description: "Retention deadline, or null when permanent.",
    },
    createdAt: { type: "string", format: "date-time" },
  },
} as const;

/**
 * The file as served by the SINGLE-file GET — the only handler that
 * passes `mintPreview`, and therefore the only response that can carry a
 * `preview_url`. List rows and the `keep` response use `fileSchema` above
 * (no `preview_url` property at all), matching `toFileDto` exactly.
 */
const fileWithPreviewSchema = {
  type: "object",
  required: fileSchema.required,
  properties: {
    ...fileSchema.properties,
    preview_url: {
      type: ["string", "null"],
      format: "uri",
      description:
        "Absolute URL of a hardened, cookie-less preview (short-lived signed token in the " +
        "query). Minted ONLY on this single-file GET — the list rows and the `keep` " +
        "response carry `capabilities.preview` instead. Non-null only for a previewable file. " +
        'Load in a `sandbox="allow-scripts"` iframe: for an `html` file that iframe is ' +
        "the ONLY context in which the markup is served as active HTML, whether or not the " +
        "instance configures a separate `USERCONTENT_URL` preview origin. Any other loading " +
        "context — a top-level navigation to the same URL above all — is served as inert " +
        "`text/plain` source, because a top-level agent document can navigate itself and so " +
        "cannot be contained. Minted on the `USERCONTENT_URL` origin when the instance " +
        "configures a separate preview domain, else same-origin.",
    },
  },
} as const;

/**
 * Errors every `/api/files` operation can answer with before its handler
 * ever runs — all three come from the shared pipeline, not from the
 * handler:
 *
 *  - `400` — `requireSpaceContext()` with no resolvable `X-Space-Id`.
 *  - `403` — the RBAC guard without `files:read`, or `requireSpaceContext()`
 *    when the header contradicts the space the credential is pinned to.
 *  - `404` — `requireSpaceContext()` when the space id is not in the
 *    caller's organization (same status the handlers use for an unreadable
 *    file, deliberately indistinguishable).
 */
const pipelineResponses = {
  "400": { $ref: "#/components/responses/ValidationError" },
  "403": { $ref: "#/components/responses/Forbidden" },
  "404": { $ref: "#/components/responses/NotFound" },
} as const;

/** The query of both galleries (`parseListFilesQuery`, `lib/list-query.ts`). */
const fileListQueryParameters = [
  {
    name: "purpose",
    in: "query",
    required: false,
    schema: { type: "string", enum: [...filePurposeValues] },
    description: "Filter by file purpose.",
  },
  {
    name: "runId",
    in: "query",
    required: false,
    schema: { type: "string" },
    description:
      "Filter to the files of this run, or of several, comma-separated (`runId=run_a,run_b`, at most 100, else `400`), for a caller who reads the run as its container (its launcher, or `runs:read-all`): those it produced, and those it was given, in its input, in its `context_files` or with its message (none of the latter when they may not read that message), each of these resolved as a file read by id. Anyone else is listed nothing of it.",
  },
  {
    name: "packageId",
    in: "query",
    required: false,
    schema: { type: "string" },
    description: "Filter to files produced by this agent package.",
  },
  {
    name: "chat_session_id",
    in: "query",
    required: false,
    schema: { type: "string" },
    description: "Filter to files anchored to this chat session.",
  },
  {
    name: "context_chat_session_id",
    in: "query",
    required: false,
    schema: { type: "string" },
    description:
      "Filter to the private conversation context: direct attachments plus files produced or consumed by the runs launched from the session and by every run of their trees (`root_run_id`).",
  },
  {
    name: "q",
    in: "query",
    required: false,
    schema: { type: "string", maxLength: 200 },
    description:
      "Case-insensitive substring search over document names. Longer than 200 characters is rejected with `400`.",
  },
  {
    name: "startingAfter",
    in: "query",
    required: false,
    schema: { type: "string" },
    description: "Keyset cursor — file id to page after (newest-first order).",
  },
  {
    name: "limit",
    in: "query",
    required: false,
    schema: { type: "integer", minimum: 1, maximum: 100, default: 20 },
    description: "Page size (1–100, default 20).",
  },
];

/** The page both galleries answer. */
const fileListResponses = {
  "200": {
    description: "A page of files.",
    headers: { ...STD_RESPONSE_HEADERS, Link: { $ref: "#/components/headers/Link" } },
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["object", "data", "hasMore", "total"],
          properties: {
            object: { type: "string", enum: ["list"] },
            data: { type: "array", items: fileSchema },
            hasMore: { type: "boolean" },
            total: {
              type: "integer",
              description: "How many files match the filters, whatever the page and the cursor.",
            },
          },
        },
      },
    },
  },
  "400": { $ref: "#/components/responses/ValidationError" },
  "401": { $ref: "#/components/responses/Unauthorized" },
  "403": { $ref: "#/components/responses/Forbidden" },
  "429": { $ref: "#/components/responses/RateLimited" },
};

/** The answers of both file metadata reads (`GET /api/files/{id}`, `GET /api/orgs/{orgId}/files/{id}`). */
const fileReadResponses = {
  "200": {
    description: "The file.",
    headers: STD_RESPONSE_HEADERS,
    content: { "application/json": { schema: fileWithPreviewSchema } },
  },
  "401": { $ref: "#/components/responses/Unauthorized" },
  ...pipelineResponses,
  "429": { $ref: "#/components/responses/RateLimited" },
};

export const filesPaths = {
  "/api/files": {
    get: {
      operationId: "listFiles",
      tags: ["Files"],
      summary: "List files",
      description:
        "Lists the files of the space named by `X-Space-Id`, newest first. It needs `files:read`, and a row shows only the files the caller may read there:\n\n" +
        "- the files of the runs they launched, or of every run of the space with `runs:read-all` (the outputs of deleted runs included);\n" +
        "- their own chat files, and their own files attached to nothing.\n\n" +
        "An end user sees only their own files.\n\n" +
        "**Filters.** `purpose`, `runId`, `packageId`, `chat_session_id`, and `context_chat_session_id` for everything a conversation holds; `q` searches the names. An unknown parameter is a `400`.\n\n" +
        '**Pages.** Follow the `Link` header\'s `rel="next"`, or send `startingAfter` with `limit`.',
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        ...fileListQueryParameters,
      ],
      // 404: a `private` space the caller is not in (`X-Space-Id`).
      responses: { ...fileListResponses, "404": { $ref: "#/components/responses/NotFound" } },
    },
  },
  "/api/orgs/{orgId}/files": {
    get: {
      operationId: "listOrgFiles",
      "x-appstrate-space": { kind: "aggregate" },
      tags: ["Files"],
      summary: "List files across the organization's spaces",
      description:
        "Lists the files of every space of the organization where the caller holds `files:read`, newest first. In each space, a row shows only the files the caller may read there:\n\n" +
        "- the files of the runs they launched, or of every run of the space with `runs:read-all` (the outputs of deleted runs included);\n" +
        "- their own chat files, and their own files attached to nothing.\n\n" +
        "Each file carries its `spaceId`; `GET /api/spaces` gives the names. `capabilities.keep` and `capabilities.delete` are true with `files:delete` in that space, and on the caller's own files.\n\n" +
        "The filters and the pages are those of `GET /api/files`. `runId` and `context_chat_session_id` find nothing outside the listed spaces.\n\n" +
        ORG_READ_REACH,
      parameters: [{ $ref: "#/components/parameters/OrgIdPath" }, ...fileListQueryParameters],
      responses: fileListResponses,
    },
  },
  "/api/orgs/{orgId}/files/{id}": {
    get: {
      operationId: "getOrgFile",
      "x-appstrate-space": { kind: "aggregate" },
      tags: ["Files"],
      summary: "Get a file's metadata in any space of the organization",
      description:
        "Returns a file's metadata from its id alone, whichever space of the organization holds it. The body is the one of `GET /api/files/{id}`, with a fresh `preview_url`.\n\n" +
        "The caller needs `files:read` in the file's space, and may read the file there: it belongs to a run they launched (or to any run, with `runs:read-all`), to one of their chats, or to nothing and is theirs. `runs:read-all` also opens the outputs of deleted runs. Any other file answers the same `404` as an unknown id.\n\n" +
        "The file carries its `spaceId`. Its content, its deletion and `keep` are under `/api/files/{id}`, in that space.\n\n" +
        ORG_READ_REACH,
      parameters: [
        { $ref: "#/components/parameters/OrgIdPath" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: fileReadResponses,
    },
  },
  "/api/files/{id}": {
    get: {
      operationId: "getFile",
      tags: ["Files"],
      summary: "Get file metadata",
      description:
        "Returns a file's metadata, with what the caller may do with it (`capabilities`) and, when it can be previewed, a fresh `preview_url`.\n\n" +
        "A credential without `files:read` is refused with `403`.\n\n" +
        FILE_BY_ID_READ,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: fileReadResponses,
    },
    delete: {
      operationId: "deleteFile",
      tags: ["Files"],
      summary: "Delete a file",
      description:
        "Deletes a file and gives its size back to the storage quota.\n\n" +
        "**Who may do this.** A caller with `files:delete` in the file's space, or the person who created the file. An API key or a token whose scopes leave `files:delete` out may not, even for its creator's files.\n\n" +
        "The caller must also see the file: the run or the chat that holds it is closed to whoever could not open it, `files:delete` or not (`404`).\n\n" +
        "A file given to a run of its own space, in its input, in its `context_files` or with its message, or given back to it from the run it continues, is a `409 file_in_use` until that run is deleted. A run of another space does not hold it.\n\n" +
        FILE_BY_ID_REACH,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "204": {
          description: "Deleted.",
          headers: REQUEST_ID_ONLY_HEADERS,
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        ...pipelineResponses,
        "409": {
          description: "File is still consumed by one or more runs of its own space.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
              example: {
                type: "about:blank",
                title: "Conflict",
                status: 409,
                detail: "This file is referenced by one or more runs and cannot be deleted",
                code: "file_in_use",
                request_id: "req_abc123",
              },
            },
          },
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/files/{id}/keep": {
    post: {
      operationId: "keepFile",
      tags: ["Files"],
      summary: "Keep a file (clear its expiry)",
      description:
        "Keeps a file for good: its `expiresAt` becomes `null`. A file already kept answers `200` unchanged.\n\n" +
        "**Who may do this.** A caller with `files:delete` in the file's space, or the person who created the file. An API key or a token whose scopes leave `files:delete` out may not, even for its creator's files.\n\n" +
        "The caller must also see the file: the run or the chat that holds it is closed to whoever could not open it, `files:delete` or not (`404`).\n\n" +
        FILE_BY_ID_REACH,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "200": {
          description:
            "The file, with `expiresAt` now null. No `preview_url` is minted on this " +
            "response — re-read `GET /api/files/{id}` for a fresh one.",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: fileSchema } },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        ...pipelineResponses,
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/files/{id}/content": {
    get: {
      operationId: "getFileContent",
      tags: ["Files"],
      summary: "Download file content",
      description:
        "Downloads a file, as an attachment. When the object storage has a public endpoint, the answer is a `307` to a signed URL that expires shortly; otherwise the bytes come in the `200`.\n\n" +
        "The file's `capabilities.download` must be `true`: a file somebody uploaded is served to them alone (`403` otherwise). A credential without `files:read` is refused with `403`.\n\n" +
        FILE_BY_ID_READ,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "200": {
          description:
            "The file bytes (proxy-stream mode). `Content-Type` is the file's own " +
            "stored MIME (never rewritten), served with `X-Content-Type-Options: nosniff` and " +
            "an `attachment` disposition — hence the `*/*` media type here rather than a fixed " +
            "`application/octet-stream`.",
          headers: {
            "Content-Disposition": {
              schema: { type: "string" },
              description: "attachment; filename=…",
            },
            "X-Content-Type-Options": {
              schema: { type: "string", enum: ["nosniff"] },
              description:
                "Always `nosniff` — the stored MIME is uploader-controlled, so the browser " +
                "must never re-interpret the body as active content.",
            },
            "Repr-Digest": {
              schema: { type: "string" },
              description:
                "RFC 9530 representation digest of the bytes, `sha-256=:<base64>:`. Present only " +
                "when the caller has the file's `metadata` capability.",
            },
          },
          content: {
            "*/*": { schema: { type: "string", format: "binary" } },
          },
        },
        "307": {
          description: "Redirect to a presigned GET URL (public-endpoint S3 mode).",
          headers: {
            Location: { schema: { type: "string", format: "uri" }, description: "Presigned URL." },
            "Repr-Digest": {
              schema: { type: "string" },
              description:
                "RFC 9530 representation digest of the bytes, `sha-256=:<base64>:` (carried on the " +
                "redirect; present only when the caller has the `metadata` capability).",
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        ...pipelineResponses,
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
} as const;
