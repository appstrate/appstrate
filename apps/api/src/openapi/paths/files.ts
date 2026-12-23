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
      description: "Stable `appfile://file_…` reference — pass in a run's file input field.",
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
      "Filter to the files of this run, or of several, comma-separated (`runId=run_a,run_b`, at most 100, else `400`), for a caller who reads the run as its container (its launcher, or `runs:read-all`): those it produced and the inputs it consumed, each input resolved as a file read by id. Anyone else is listed nothing of it.",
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
        "List the files visible to the caller in the current space. Requires the " +
        "`files:read` permission (the family gate — mirrors `runs:read`); on top of it, " +
        "each row is filtered by its own container ACL, so a member sees the files of the " +
        "runs it may read (the whole space with `runs:read-all`, otherwise the runs it " +
        "launched) plus its own chat and container-less files, and end-users see only " +
        "their own. Filter by `purpose`, " +
        "`runId`, `packageId`, `chat_session_id`, or a chat session's complete context; " +
        "search names with `q`, and paginate with `startingAfter` + `limit`, or follow the `Link` header's " +
        '`rel="next"`. An unknown query parameter or an ' +
        "invalid `purpose` is rejected with 400.",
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
        "Read-only gallery of every space of the organization where the caller holds `files:read`, newest first, paginated with `startingAfter` + `limit` (or the `Link` header's `rel=\"next\"`) across the spaces. Each row follows the rules of its own space: the files of every run there where the caller holds `runs:read-all` (and the deliverables those runs left behind), otherwise the files of the runs they launched — plus their own chat and container-less files; `capabilities.keep` / `capabilities.delete` follow `files:delete` in the row's space. Each row carries its `spaceId`; map it to a name with `GET /api/spaces`. Takes the filters of `GET /api/files`; a `runId` or `context_chat_session_id` resolves only inside the listed spaces. " +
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
        "One file's metadata, in whichever space of the organization holds it — `GET /api/files/{id}` without `X-Space-Id`, with the same body (a freshly minted `preview_url` included), judged in the file's own space: it needs `files:read` there, and on top of it access is inherited from the file's container (the files of every run there where the caller holds `runs:read-all`, otherwise the files of the runs they launched, plus their own chat and container-less files). The file carries its `spaceId`; its content, deletion and keep go to `/api/files/{id}/…` in that space. 404, the same as for an unknown id, for a file in a space the caller does not reach or does not read files in. " +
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
        "Fetch a file's metadata, including what the caller may do with it (`capabilities`) and — for a " +
        "previewable file — a freshly minted `preview_url`. " +
        FILE_BY_ID_READ +
        " On top of it access is inherited from the file's container. A credential whose " +
        "scopes omit `files:read` is refused (403).",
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
        "Delete a file (storage object + row) and release its quota. " +
        FILE_BY_ID_REACH +
        " Allowed with the `files:delete` permission in the file's space, or for the file's " +
        "own creator on a credential that admits `files:delete` — an API key or token whose " +
        "scopes omit it does not inherit its creator's files. A file consumed by a run of its " +
        "own space cannot be deleted until those runs are removed; a run of another space " +
        "keeps no claim on it.",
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
        "Pin a file so it is never swept by the retention GC: clears its `expires_at` " +
        "(sets it to null / permanent). Allowed for a caller with the `files:delete` " +
        "permission in the file's space, or the file's own creator on a credential that admits " +
        "`files:delete` — an API key or token whose scopes omit it does not inherit its " +
        "creator's files. Idempotent — keeping an " +
        "already-permanent file is a no-op that returns 200 with the unchanged file. " +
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
        "Download the file bytes with `Content-Disposition: attachment`. " +
        FILE_BY_ID_READ +
        " A credential whose scopes omit `files:read` is refused (403). When object storage supports it (S3 with a public " +
        "endpoint), responds `307` with a short-lived presigned `Location`; otherwise " +
        "proxy-streams the bytes (`200`). Also gated by the file's `capabilities.download` " +
        "— a user upload is served only to its creator (403 otherwise).",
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
