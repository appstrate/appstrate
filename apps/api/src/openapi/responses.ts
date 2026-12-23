// SPDX-License-Identifier: Apache-2.0

import { REQUEST_ID_ONLY_HEADERS, STD_RESPONSE_HEADERS } from "./headers.ts";

/** The `content` of an error response: an RFC 9457 `ProblemDetail`. */
export const problemContent = {
  "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
} as const;

/**
 * The `content` of a 409 that may be `missing_integration_connection`: `anyOf`, since that problem
 * IS a `ProblemDetail` (a `oneOf` would match both), and only it types its `errors[].code`.
 */
export const connectionConflictContent = {
  "application/problem+json": {
    schema: {
      anyOf: [
        { $ref: "#/components/schemas/ProblemDetail" },
        { $ref: "#/components/schemas/MissingIntegrationConnectionProblem" },
      ],
    },
  },
} as const;

/** The `content` of a 404 that may be `agent_not_active_in_space`: `anyOf`, as above. */
export const agentNotActiveContent = {
  "application/problem+json": {
    schema: {
      anyOf: [
        { $ref: "#/components/schemas/ProblemDetail" },
        { $ref: "#/components/schemas/AgentNotActiveInSpaceProblem" },
      ],
    },
  },
} as const;

/** The `content` of a 409 that may be `connection_pinned`: `anyOf`, as above. */
export const connectionPinnedContent = {
  "application/problem+json": {
    schema: {
      anyOf: [
        { $ref: "#/components/schemas/ProblemDetail" },
        { $ref: "#/components/schemas/ConnectionPinnedProblem" },
      ],
    },
  },
} as const;

/** The `content` of a 403 that may be `inline_run_not_allowed_in_space`: `anyOf`, as above. */
export const inlineRunForbiddenContent = {
  "application/problem+json": {
    schema: {
      anyOf: [
        { $ref: "#/components/schemas/ProblemDetail" },
        { $ref: "#/components/schemas/InlineRunNotAllowedProblem" },
      ],
    },
  },
} as const;

/**
 * The `content` of a JSON-RPC 2.0 error whose `id` is `id`; without one, of an error naming no
 * request (JSON-RPC in MCP 2026-07-28: `id` is absent, not `null`).
 */
function jsonRpcErrorContent(id?: { readonly type: string | readonly string[] }) {
  return {
    "application/json": {
      schema: {
        type: "object",
        description: "A JSON-RPC 2.0 error envelope.",
        properties: {
          jsonrpc: { type: "string", enum: ["2.0"] },
          ...(id ? { id } : {}),
          error: {
            type: "object",
            properties: {
              code: { type: "integer" },
              message: { type: "string" },
              data: {},
            },
            required: ["code", "message"],
          },
        },
        required: id ? ["jsonrpc", "id", "error"] : ["jsonrpc", "error"],
      },
    },
  };
}

/** A refusal the MCP SDK transport answers itself: a JSON-RPC 2.0 error with `id: null`. */
function jsonRpcTransportError(description: string) {
  return { description, content: jsonRpcErrorContent({ type: "null" }) };
}

/** The body of an MCP Streamable HTTP POST. */
export const jsonRpcRequestBody = {
  required: true,
  content: {
    "application/json": {
      schema: {
        type: "object",
        description: "A JSON-RPC 2.0 request envelope (MCP Streamable HTTP).",
        properties: {
          jsonrpc: { type: "string", enum: ["2.0"] },
          id: { type: ["string", "number", "null"] },
          method: { type: "string" },
          params: { type: "object", additionalProperties: true },
        },
        required: ["jsonrpc", "method"],
      },
    },
  },
} as const;

/** A 2026-07-28 request for a method the server lacks. */
export const mcpUnknownMethod = {
  description:
    "2026-07-28 requests only: the method is not one this server handles (`-32601`), as a " +
    "JSON-RPC error carrying the request's `id`.",
  content: jsonRpcErrorContent({ type: ["string", "number"] }),
};

/** What the MCP transport answers itself on a dual-era endpoint, before any tool runs. */
export const mcpTransportResponses = {
  "404": mcpUnknownMethod,
  "406": jsonRpcTransportError(
    "2025-era requests only: `Accept` does not list both `application/json` and " +
      "`text/event-stream` (`-32000`). A 2026-07-28 request needs no `Accept`.",
  ),
  "413": {
    description:
      "`payload_too_large` — the request body exceeds the global `API_BODY_LIMIT_BYTES` cap " +
      "(enforced by the body-limit middleware, before the MCP transport).",
    content: problemContent,
  },
  "415": jsonRpcTransportError("`Content-Type` is not `application/json` (`-32000`)."),
};

/**
 * The transport's 400, both eras. The error carries the request's `id` when the body holds one
 * the transport could read, `null` otherwise.
 */
export const MCP_TRANSPORT_400_DESCRIPTION =
  "the MCP transport's JSON-RPC error, with the request's `id` when it could be read and `null` " +
  "otherwise — unparseable JSON (`-32700`) or an invalid JSON-RPC message or batch " +
  "(`-32700`/`-32600`); on the 2025 era an unsupported `MCP-Protocol-Version` header " +
  "(`-32000`); on the 2026-07-28 era an unsupported version (`-32022`), a header that disagrees " +
  "with the body (`-32020`) or a 2026-07-28 `MCP-Protocol-Version` header without the `_meta` " +
  "envelope (`-32602`)";

export const mcpTransport400Content = jsonRpcErrorContent({ type: ["string", "number", "null"] });

/** The refusal of a cookie request whose `Origin` is not trusted, ahead of its authentication. */
export const MCP_UNTRUSTED_ORIGIN_DESCRIPTION =
  "an `Origin` header that is not an origin of this platform (`APP_URL`, `TRUSTED_ORIGINS`), " +
  "`null` included, on a request that carries a cookie and no bearer token: a JSON-RPC error " +
  "(`-32000`) without an `id`, sent before the credentials are read. No other request is concerned";

export const mcpUntrustedOriginContent = jsonRpcErrorContent();

/**
 * Reusable OpenAPI response definitions — RFC 9457 Problem Details format.
 */
export const responses = {
  ModelConfigNotResolved: {
    description:
      "The connection (or the pairing, or the credential to reconnect) names no usable model configuration. `model_config_required` — no `config_id`, the organization has no configuration for the provider's family and the caller does not hold `models:write`, the only grant that creates one; pass `config_id` or ask a member who manages models. `model_config_ambiguous` — no `config_id` and several configurations of the family could take it, even counting only those of its side; pass `config_id` (the problem body carries `config_count`). `model_config_provided_by_organization` / `model_config_provided_by_members` — the connection is of the side its configuration is not provided by (at redeem: the configuration changed side since the mint).",
    headers: REQUEST_ID_ONLY_HEADERS,
    content: problemContent,
  },
  ModelConfigProvidedBySideRefused: {
    description:
      "`model_config_provided_by_organization` / `model_config_provided_by_members` — the credential is of the side its model configuration is not provided by (a personal connection to a configuration provided by the organization, or an organization connection to one provided by members): it serves nothing and is not probed.",
    headers: REQUEST_ID_ONLY_HEADERS,
    content: problemContent,
  },
  VersionArtifactUnavailable: {
    description:
      "The selected published version's archive is missing, corrupt, or lacks the content entry its type requires (`prompt.md` for an agent, `SKILL.md` for a skill) — `version_artifact_unavailable`. Nothing is substituted for it, not even the working copy, and nothing is written. When the version is about to run (a run or schedule) and `AFPS_SIGNATURE_POLICY` is `required`, the signature gate answers first: a corrupt archive is `bundle_invalid` and an unsigned or untrusted one `bundle_signature_invalid`, both 422. An archive past the decompression ceiling answers `422 package_archive_unreadable`.",
    headers: REQUEST_ID_ONLY_HEADERS,
    content: problemContent,
  },
  Unauthorized: {
    description: "Missing or invalid authentication",
    headers: {
      "WWW-Authenticate": { $ref: "#/components/headers/WWWAuthenticate" },
    },
    content: {
      "application/problem+json": {
        schema: { $ref: "#/components/schemas/ProblemDetail" },
        example: {
          type: "https://docs.appstrate.dev/errors/unauthorized",
          title: "Unauthorized",
          status: 401,
          detail: "Invalid or missing session",
          code: "unauthorized",
          request_id: "req_abc123",
        },
      },
    },
  },
  ContextRequired: {
    description:
      "The request names no organization or no space: `X-Org-Id`, or `X-Space-Id` on an operation " +
      "that takes it, is missing and the credential is not bound to one (`invalid_request`, with " +
      "the header in `param`).",
    content: {
      "application/problem+json": {
        schema: { $ref: "#/components/schemas/ProblemDetail" },
        example: {
          type: "https://docs.appstrate.dev/errors/invalid-request",
          title: "Invalid Request",
          status: 400,
          detail: "X-Org-Id header is required",
          code: "invalid_request",
          param: "X-Org-Id",
          request_id: "req_abc123",
        },
      },
    },
  },
  Forbidden: {
    description:
      "The caller lacks the permission this operation requires (`forbidden`), is not a member of " +
      "the organization (`forbidden`), or has no role in the space of `X-Space-Id` " +
      "(`not_a_space_member`).",
    content: {
      "application/problem+json": {
        schema: { $ref: "#/components/schemas/ProblemDetail" },
        example: {
          type: "https://docs.appstrate.dev/errors/forbidden",
          title: "Forbidden",
          status: 403,
          detail: "Insufficient permissions",
          code: "forbidden",
          request_id: "req_abc123",
        },
      },
    },
  },
  NotFound: {
    description: "Resource not found",
    content: {
      "application/problem+json": {
        schema: { $ref: "#/components/schemas/ProblemDetail" },
        example: {
          type: "https://docs.appstrate.dev/errors/not-found",
          title: "Not Found",
          status: 404,
          detail: "Resource not found",
          code: "not_found",
          request_id: "req_abc123",
        },
      },
    },
  },
  NotAnIntegration: {
    description: "The package is not an integration (`wrong_package_type`).",
    headers: REQUEST_ID_ONLY_HEADERS,
    content: problemContent,
  },
  SpaceNotFound: {
    description:
      "The space of `X-Space-Id` does not exist in the organization, or is private and the caller " +
      "has no role in it (`not_found`).",
    content: {
      "application/problem+json": {
        schema: { $ref: "#/components/schemas/ProblemDetail" },
        example: {
          type: "https://docs.appstrate.dev/errors/not-found",
          title: "Not Found",
          status: 404,
          detail: "Space 'spc_abc123' not found in this organization",
          code: "not_found",
          request_id: "req_abc123",
        },
      },
    },
  },
  PreconditionFailed: {
    description:
      "`If-Match` does not match the resource's current `ETag`: it changed since it was read. Nothing was written. The response carries the current `ETag`; re-read, reapply, retry.",
    headers: { ...REQUEST_ID_ONLY_HEADERS, ETag: { $ref: "#/components/headers/ETag" } },
    content: {
      "application/problem+json": {
        schema: { $ref: "#/components/schemas/ProblemDetail" },
        example: {
          type: "https://docs.appstrate.dev/errors/precondition-failed",
          title: "Precondition Failed",
          status: 412,
          detail:
            "The resource changed since you read it: If-Match does not match its current ETag. Re-read it, reapply your change, and send the new ETag.",
          code: "precondition_failed",
          request_id: "req_abc123",
        },
      },
    },
  },
  PreconditionRequired: {
    description: "The write requires an `If-Match` header and none was sent (RFC 6585 §3).",
    headers: REQUEST_ID_ONLY_HEADERS,
    content: {
      "application/problem+json": {
        schema: { $ref: "#/components/schemas/ProblemDetail" },
        example: {
          type: "https://docs.appstrate.dev/errors/precondition-required",
          title: "Precondition Required",
          status: 428,
          detail:
            "This write requires an If-Match header carrying the ETag of the representation you read. GET the resource, then send its ETag.",
          code: "precondition_required",
          request_id: "req_abc123",
        },
      },
    },
  },
  ValidationError: {
    description:
      'Validation error. Body-level failures emit `code: "validation_failed"` ' +
      "with a populated `errors[]` array listing every offending field in one " +
      "response. Single-field failures outside the body (query params, headers) " +
      'still use `code: "invalid_request"` with the `param` pointer.',
    content: {
      "application/problem+json": {
        schema: { $ref: "#/components/schemas/ProblemDetail" },
        examples: {
          aggregated: {
            summary: "Multiple body fields failed validation",
            value: {
              type: "https://docs.appstrate.dev/errors/validation-failed",
              title: "Validation Failed",
              status: 400,
              detail: "name: Invalid input: expected string, received undefined (+2 more)",
              code: "validation_failed",
              request_id: "req_abc123",
              errors: [
                {
                  field: "name",
                  code: "required",
                  message: "Invalid input: expected string, received undefined",
                },
                { field: "email", code: "invalid_format", message: "Invalid email address" },
                {
                  field: "age",
                  code: "invalid_type",
                  message: "Invalid input: expected number, received string",
                },
              ],
            },
          },
          singleField: {
            summary: "Single non-body field failed validation",
            value: {
              type: "https://docs.appstrate.dev/errors/invalid-request",
              title: "Invalid Request",
              status: 400,
              detail: "Field is required",
              code: "invalid_request",
              param: "limit",
              request_id: "req_abc123",
            },
          },
        },
      },
    },
  },
  RateLimited: {
    description: "Too many requests",
    headers: {
      ...REQUEST_ID_ONLY_HEADERS,
      "Retry-After": { $ref: "#/components/headers/RetryAfter" },
      RateLimit: { $ref: "#/components/headers/RateLimit" },
      "RateLimit-Policy": { $ref: "#/components/headers/RateLimitPolicy" },
    },
    content: {
      "application/problem+json": {
        schema: { $ref: "#/components/schemas/ProblemDetail" },
        example: {
          type: "https://docs.appstrate.dev/errors/rate-limited",
          title: "Rate Limited",
          status: 429,
          detail: "Too many requests. Please try again shortly.",
          code: "rate_limited",
          request_id: "req_abc123",
          retry_after: 30,
        },
      },
    },
  },
  IdempotencyInProgress: {
    description: "A request with the same Idempotency-Key is already being processed",
    headers: REQUEST_ID_ONLY_HEADERS,
    content: {
      "application/problem+json": {
        schema: { $ref: "#/components/schemas/ProblemDetail" },
        example: {
          type: "https://docs.appstrate.dev/errors/idempotency-in-progress",
          title: "Idempotency In Progress",
          status: 409,
          detail:
            "A request with the same Idempotency-Key is already being processed. Please wait and retry.",
          code: "idempotency_in_progress",
          request_id: "req_abc123",
        },
      },
    },
  },
  /**
   * The 409 every run-creation operation answers with — idempotency guard or
   * deletion reservation. Shared so an operation cannot document one and
   * return the other.
   */
  RunAdmissionConflict: {
    description:
      "`idempotency_in_progress` — a request with the same `Idempotency-Key` is already being " +
      "processed; wait and retry. Or `org_deleting` — the organization's deletion is reserved, " +
      "so no new work is admitted and a retry will not succeed. Or `missing_integration_connection` — " +
      "a declared integration blocks the launch: `errors[]` carries one item per integration " +
      "(`field: integrations.<id>`), and a `must_choose_connection` item lists " +
      "`candidate_connections` to pick from via `connection_overrides`. What does not block is " +
      "a `warnings[]` item of the success response (see LaunchWarnings). Or `model_credential_required` — " +
      "no connection of the model's configuration serves it for the caller (the organization has none that serves it, and the caller has no usable personal one). " +
      "Or `sandbox_backend_missing` — the run would carry an integration that runs locally " +
      "(`@appstrate/sandbox` among them: bound to a connection, or needing none, and active in the " +
      "space) and this instance has no sandbox backend; judged once its connections resolve, before " +
      "any credential is decrypted, no run is created. A non-required one the run starts without " +
      "needs no sandbox.",
    headers: REQUEST_ID_ONLY_HEADERS,
    content: {
      "application/problem+json": {
        ...connectionConflictContent["application/problem+json"],
        examples: {
          idempotencyInProgress: {
            summary: "Same Idempotency-Key still in flight",
            value: {
              type: "https://docs.appstrate.dev/errors/idempotency-in-progress",
              title: "Idempotency In Progress",
              status: 409,
              detail:
                "A request with the same Idempotency-Key is already being processed. Please wait and retry.",
              code: "idempotency_in_progress",
              request_id: "req_abc123",
            },
          },
          orgDeleting: {
            summary: "The organization's deletion is reserved",
            value: {
              type: "https://docs.appstrate.dev/errors/org-deleting",
              title: "Organization Is Being Deleted",
              status: 409,
              detail: "This organization is being deleted; no new work can be admitted.",
              code: "org_deleting",
              request_id: "req_abc123",
            },
          },
          missingIntegrationConnection: {
            summary: "A required integration has no usable connection",
            value: {
              type: "https://docs.appstrate.dev/errors/missing-integration-connection",
              title: "Missing Integration Connection",
              status: 409,
              detail: "Integration '@acme/gmail' is not connected",
              code: "missing_integration_connection",
              request_id: "req_abc123",
              errors: [
                {
                  field: "integrations.@acme/gmail",
                  code: "not_connected",
                  message: "Integration '@acme/gmail' is not connected",
                },
              ],
            },
          },
        },
      },
    },
  },
  /** The last owner leaving — the one exit that can empty the owner set. */
  LastOwner: {
    description:
      "`last_owner` — the operation would leave the organization without an owner. Promote another member to owner first, or delete the organization.",
    headers: REQUEST_ID_ONLY_HEADERS,
    content: {
      "application/problem+json": {
        schema: { $ref: "#/components/schemas/ProblemDetail" },
        example: {
          type: "https://docs.appstrate.dev/errors/last-owner",
          title: "Conflict",
          status: 409,
          detail:
            "An organization must keep at least one owner. Promote another member to owner first, or delete the organization.",
          code: "last_owner",
          request_id: "req_abc123",
        },
      },
    },
  },
  /** A stored credential the operation needs is under a key id the keyring lacks. */
  EncryptionKeyUnavailable: {
    description:
      "`encryption_key_unavailable` — a stored credential this operation needs is encrypted under a key id missing from the platform's keyring. Operator configuration, not a dead credential: nothing is flagged for reconnection, the platform logs the missing kid as an error, and the same request succeeds once the key is restored.",
    content: {
      "application/problem+json": {
        schema: { $ref: "#/components/schemas/ProblemDetail" },
      },
    },
  },
  /** A run launch refused: boot not finished, or a stored credential's key is missing. */
  RunLaunchUnavailable: {
    description:
      "`run_capacity_starting` — the platform is still starting: its orphan-run cleanup and first runtime initialisation are not done, so no run is accepted yet and no run is created. Transient; retry after the `Retry-After` delay (seconds). The rest of the API already answers. `encryption_key_unavailable` — a stored credential this operation needs is encrypted under a key id missing from the platform's keyring. Operator configuration, not a dead credential: nothing is flagged for reconnection, the platform logs the missing kid as an error, and the same request succeeds once the key is restored.",
    headers: {
      "Retry-After": {
        description: "Seconds to wait before retrying (`run_capacity_starting`).",
        schema: { type: "integer" },
      },
    },
    content: {
      "application/problem+json": {
        schema: { $ref: "#/components/schemas/ProblemDetail" },
      },
    },
  },
  InternalServerError: {
    description: "Unexpected server error",
    content: {
      "application/problem+json": {
        schema: { $ref: "#/components/schemas/ProblemDetail" },
        example: {
          type: "https://docs.appstrate.dev/errors/internal-error",
          title: "Internal Server Error",
          status: 500,
          detail: "An unexpected error occurred. Please try again or contact support.",
          code: "internal_error",
          request_id: "req_abc123",
        },
      },
    },
  },
  /**
   * A STORED package artifact cannot be served: it could not be expanded within
   * the platform's decompression ceiling, or the selected published version's
   * archive is gone. Shared by the file-explorer and download operations,
   * which all read the caller's own package and share one remedy (republish).
   *
   * `POST .../fork` deliberately does NOT `$ref` this: its 422 carries two
   * facts true only on that boundary — nothing was written, and the source
   * belongs to another organization so the caller cannot republish it.
   */
  PackageArchiveUnreadable: {
    description:
      "The stored archive cannot be served. `package_archive_unreadable`: it expands past the " +
      "package decompression ceiling and was refused — the SAME ceiling the import gate applies, " +
      "so reaching it means the archive is a bomb or was stored before the gate covered this " +
      "path; republish the package. `version_artifact_unavailable`: the selected PUBLISHED " +
      "version exists but its archive is gone from storage; nothing is substituted for it, the " +
      "draft included. RFC 9457 problem+json.",
    headers: REQUEST_ID_ONLY_HEADERS,
    content: {
      "application/problem+json": {
        schema: { $ref: "#/components/schemas/ProblemDetail" },
        example: {
          type: "https://docs.appstrate.dev/errors/package-archive-unreadable",
          title: "Package Archive Unreadable",
          status: 422,
          detail:
            "The package archive expands past the 50 MB decompression limit and was refused (decompressed-budget-exceeded). Republish the package from bytes that fit the limit.",
          code: "package_archive_unreadable",
          request_id: "req_abc123",
        },
      },
    },
  },
  /**
   * The 404 shared by both schedule writes.
   *
   * It is NOT one cause on both: `POST` resolves the manifest the schedule will
   * FIRE and 404s a never-published agent (`assertScheduleTargetValid`), while
   * `PATCH` loads the schedule row FIRST (`loadScheduleOr404`) — so an unknown
   * schedule id is the DOMINANT 404 there, and the publish cause only reaches
   * `PATCH` when the patch carries `input` or `version_override`. The description
   * therefore names every cause and says which operation each belongs to; the
   * component is shared so the two operations cannot drift, not because they
   * refuse for identical reasons.
   *
   * It was written out inline on `POST` only, so `PATCH` declared the generic
   * `NotFound` while returning this — and the test that was supposed to catch
   * that read the create operation alone and reported green. Then the first fix
   * `$ref`'d POST's wording onto PATCH verbatim, which left PATCH's own primary 404
   * (unknown schedule id) undocumented.
   */
  NoPublishedVersion: {
    description:
      "Resource not found. On `PATCH /api/schedules/{id}`, most commonly the schedule id itself " +
      "does not exist (or belongs to another space) — that check runs first. Both writes " +
      "also answer 404 when the target agent does not exist, or has no published version " +
      "(`no_published_version`): on `POST` always, on `PATCH` when the patch carries `input` or " +
      "`version_override`. A schedule with no `version_override` fires the PUBLISHED manifest, " +
      "so a never-published agent is refused at the write rather than 404ing on every tick; pin " +
      'the working copy with `version_override: "draft"` to schedule it anyway.',
    content: {
      "application/problem+json": {
        schema: { $ref: "#/components/schemas/ProblemDetail" },
        example: {
          type: "https://docs.appstrate.dev/errors/not-found",
          title: "Not Found",
          status: 404,
          detail: "Agent '@acme/reporter' has no published version",
          code: "no_published_version",
          request_id: "req_abc123",
        },
      },
    },
  },
  ViewAsRefused: {
    description:
      "The `X-View-As` role preview was refused. `invalid_view_as` — the header does not parse " +
      "(bad grammar, unknown key, `space` without `role`). `view_as_unsupported` — the credential " +
      "cannot carry a persona: only a cookie session and the CLI/instance token authenticate the " +
      "user themselves; every other credential carries a ceiling of its own and no session to " +
      "narrow. The other refusals reuse the " +
      "statuses already documented on this operation: `403 view_as_forbidden` when the real org " +
      "role is not owner/admin or the role is not grantable by the caller in that space, and " +
      "`404 view_as_not_found` when the space is not in the organization, the custom role does " +
      "not exist, or the organization named alongside the persona is not the caller's. Those four " +
      'codes are the complete set that means "drop the preview" — a plain `not_found` under an ' +
      "active persona is the previewed role's own wall, not a refusal of the persona. A refused " +
      "preview is never answered with the caller's real permissions.",
    content: {
      "application/problem+json": {
        schema: { $ref: "#/components/schemas/ProblemDetail" },
        examples: {
          invalid: {
            summary: "Header does not parse",
            value: {
              type: "https://docs.appstrate.dev/errors/invalid-view-as",
              title: "Invalid View-As Header",
              status: 400,
              detail: "X-View-As could not be parsed: space and role must be provided together",
              code: "invalid_view_as",
              param: "X-View-As",
              request_id: "req_abc123",
            },
          },
          notFound: {
            summary: "The persona names something that is gone",
            value: {
              type: "https://docs.appstrate.dev/errors/view-as-not-found",
              title: "View-As Target Not Found",
              status: 404,
              detail: "Space 'spc_…' not found in this organization",
              code: "view_as_not_found",
              param: "X-View-As",
              request_id: "req_abc123",
            },
          },
          unsupported: {
            summary: "Credential cannot carry a persona",
            value: {
              type: "https://docs.appstrate.dev/errors/view-as-unsupported",
              title: "View-As Not Supported",
              status: 400,
              detail:
                "X-View-As is only supported for a user session or the CLI/instance token, not for api_key authentication.",
              code: "view_as_unsupported",
              param: "X-View-As",
              request_id: "req_abc123",
            },
          },
        },
      },
    },
  },
  IdempotencyConflict: {
    description: "Same Idempotency-Key used with a different method, URL or body",
    headers: REQUEST_ID_ONLY_HEADERS,
    content: {
      "application/problem+json": {
        schema: { $ref: "#/components/schemas/ProblemDetail" },
        example: {
          type: "https://docs.appstrate.dev/errors/idempotency-conflict",
          title: "Idempotency Conflict",
          status: 422,
          detail:
            "This Idempotency-Key was already used with a different method, URL or body. Use a new key for different requests.",
          code: "idempotency_conflict",
          request_id: "req_abc123",
        },
      },
    },
  },
} as const;

export const scopedRunListValidationError = {
  $ref: "#/components/responses/ValidationError",
  description:
    "Unknown query parameter, limit outside its range, unrecognized status, or search longer than 200 characters.",
} as const;

/** A successful page of space, organization, agent or schedule runs. */
export const runListPage = {
  description: "Paginated run list",
  headers: {
    ...STD_RESPONSE_HEADERS,
    Link: { $ref: "#/components/headers/Link" },
  },
  content: {
    "application/json": {
      schema: {
        type: "object",
        required: ["object", "data", "total", "hasMore"],
        properties: {
          object: { type: "string", enum: ["list"] },
          data: {
            type: "array",
            items: { $ref: "#/components/schemas/RunListRow" },
          },
          total: { type: "integer" },
          hasMore: { type: "boolean" },
        },
      },
    },
  },
} as const;
