// SPDX-License-Identifier: Apache-2.0

/**
 * RFC 9457 — Problem Details for HTTP APIs.
 *
 * All API errors use `application/problem+json` with standard fields
 * (type, title, status, detail, instance) plus Stripe-like extensions
 * (code, param, request_id, retry_after, errors[]).
 *
 * @see https://www.rfc-editor.org/rfc/rfc9457
 */

import type { ConnectionResolutionSource, InsufficientScopesRemedy } from "./integration.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ProblemDetail {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance: string;
  code: string;
  request_id: string;
  param?: string;
  retry_after?: number;
  errors?: ValidationFieldError[];
  /** Typed acquisition refusal extensions emitted by integration login flows. */
  login_refusal?: "grant" | "integration";
  integration_diagnostic?: string;
}

export interface ValidationFieldError {
  field: string;
  code: string;
  message: string;
  /**
   * Human-readable title. Preserved so throwing wrappers can surface the
   * historical title (e.g. "Empty Prompt") in fail-fast mode instead of the
   * machine code. Optional — Zod-originated entries don't carry one.
   */
  title?: string;
  /** 1-based position in the offending file, when the validator knows one (a YAML syntax error). */
  line?: number;
  column?: number;
}

/**
 * A `ValidationFieldError` carrying the connection-resolution "smuggle" fields
 * surfaced by the integration connection resolver
 * (`translateResolutionError`, 409 items and launch `warnings` alike). These snake_case extras let the dashboard's
 * MissingConnections UI act on a 409 / readiness error without parsing the
 * `detail` string. Each field is populated only for the matching resolution
 * `code`; all are optional.
 */
export interface ResolutionFieldError extends ValidationFieldError {
  /**
   * `must_choose_connection` — the connections the caller may pick from, each
   * carrying the fields that tell them apart (`label`, `account_id`,
   * `owned_by_actor`, `scopes_granted`, `missing_scopes`, `extra_scopes`, `refused_broader`) and
   * `needs_reconnection` — a dead one is listed but must be reconnected before a run can use it. Pick some and send their `id`s back
   * in the request's `connection_overrides` map. Ids alone would force a second
   * round-trip through the connection list before the caller could choose.
   * On the credential proxy the candidates are the `X-Run-Id` run's bound set
   * (else every own and shared connection), and the retry names one in
   * `X-Connection-Id`.
   */
  candidate_connections?: {
    id: string;
    label: string;
    account_id: string;
    owned_by_actor: boolean;
    needs_reconnection: boolean;
    scopes_granted: string[];
    missing_scopes: string[];
    extra_scopes: string[];
    refused_broader: boolean;
  }[];
  /** `needs_reconnection`: the affected row, which a replacement remedy must rebind; `insufficient_scopes` / `excess_scopes`: the refused row; `auth_serves_no_selected_tool`: the member to remove. */
  connection_id?: string;
  /** `insufficient_scopes` — OAuth scopes the selected tools require that the connection lacks. */
  missing_scopes?: string[];
  /** `excess_scopes` — OAuth scopes the connection grants that the agent does not ask for. */
  extra_scopes?: string[];
  remedy?: InsufficientScopesRemedy;
  /**
   * The connect-flow codes (`CONNECT_FLOW_CODES`) except `needs_reconnection` — OAuth scopes the
   * run's selected tools require on `auth_key`. Forward as `scopes` when starting a new connection.
   */
  required_scopes?: string[];
  /** The connect-flow codes — the auth the connect flow must target (`/auths/{authKey}/connect/...`). */
  auth_key?: string;
  /**
   * `insufficient_scopes` / `excess_scopes` / `needs_reconnection` — true when the connection
   * belongs to the calling actor. Only its owner may re-consent that row
   * (reconnect, or a chosen upgrade); a foreign-owned one is a read-only error.
   */
  owned_by_actor?: boolean;
  /**
   * `auth_key_mismatch` / `auth_key_serves_no_selected_tool` /
   * `auth_key_on_unauthenticated_integration` — the dep's `auth_key` (AFPS §4.1).
   */
  required_auth_key?: string;
  /** `auth_key_mismatch` — auth keys the actor's existing connections use. */
  available_auth_keys?: string[];
  /** The cascade layer whose set failed, or that chose `[]` (the `*integration_unbound` codes). */
  source?: ConnectionResolutionSource;
  /**
   * Ready-to-open hosted-connect link for THIS item. Present only on a
   * run-kickoff 409 (or launch `warnings`) whose caller opted in (`RUN_CONNECT_OFFERS_HEADER`, whose
   * docblock states who may), and only on the items an oauth2 connect flow can
   * clear for the calling actor. Single-use and short-lived (`expiresAt`):
   * open it — never store it, and never call the connect kickoff as well,
   * which would mint a second link.
   */
  connect_url?: string;
  /** Absolute expiry (RFC 3339) of `connect_url`. */
  expiresAt?: string;
  /** Integration package id `connect_url` connects (`@scope/name`). */
  packageId?: string;
}

// ---------------------------------------------------------------------------
// Base error class
// ---------------------------------------------------------------------------

const DOCS_BASE = "https://docs.appstrate.dev/errors";

function codeToType(code: string): string {
  return `${DOCS_BASE}/${code.replace(/_/g, "-")}`;
}

/**
 * Keys `ProblemDetail` owns. An extension member may never take one of these,
 * present in this instance or not — see `toProblemDetail`.
 */
const RESERVED_PROBLEM_KEYS: ReadonlySet<string> = new Set<string>([
  "type",
  "title",
  "status",
  "detail",
  "instance",
  "code",
  "request_id",
  "param",
  "retry_after",
  "errors",
]);

/**
 * Throwable API error that serialises to RFC 9457 Problem Details.
 * Middleware catches it and sends the response automatically.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly title: string;
  readonly param?: string;
  readonly retryAfter?: number;
  readonly fieldErrors?: ValidationFieldError[];
  readonly headers?: Record<string, string>;
  readonly extensions?: Readonly<Record<string, unknown>>;

  constructor(opts: {
    status: number;
    code: string;
    title: string;
    detail: string;
    param?: string;
    retryAfter?: number;
    errors?: ValidationFieldError[];
    headers?: Record<string, string>;
    /**
     * RFC 9457 §3.2 extension members merged into the problem body. Use for
     * the machine-readable half of an error the client must act on — never for
     * internal detail, which belongs in `cause` (log-only).
     */
    extensions?: Readonly<Record<string, unknown>>;
    /**
     * The underlying failure, when this error is raised from a `catch`.
     *
     * lint's `preserve-caught-error` only inspects `throw new <builtin
     * Error>`, so it cannot see a custom class — this parameter is what makes
     * the obligation expressible for the one thrown ~20 times inside a catch.
     * Same treatment `PackageZipError` got, adapted to this class's
     * single-options-object shape.
     *
     * It is LOG-ONLY. {@link ApiError.toProblemDetail} reads `message` and
     * never `cause`, because a cause routinely holds internal detail (SQL
     * constraint names, upstream URLs) and the problem body is a public
     * contract. The API error handler is what renders it, into the log.
     */
    cause?: unknown;
  }) {
    // Only pass ErrorOptions when there IS a cause, so an ApiError raised
    // outside a catch carries no `cause` own property at all rather than one
    // set to `undefined`.
    super(opts.detail, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "ApiError";
    this.status = opts.status;
    this.code = opts.code;
    this.title = opts.title;
    this.param = opts.param;
    this.retryAfter = opts.retryAfter;
    this.fieldErrors = opts.errors;
    this.headers = opts.headers;
    this.extensions = opts.extensions;
  }

  /**
   * This error with `changes` applied: every other member (status, code, title, `retryAfter`,
   * headers, and those of `changes` left out) carries over as it is.
   */
  with(
    changes: Partial<
      Pick<
        ConstructorParameters<typeof ApiError>[0],
        "detail" | "param" | "errors" | "extensions" | "cause"
      >
    >,
  ): ApiError {
    return new ApiError({
      status: this.status,
      code: this.code,
      title: this.title,
      detail: changes.detail ?? this.message,
      param: changes.param ?? this.param,
      retryAfter: this.retryAfter,
      errors: changes.errors ?? this.fieldErrors,
      headers: this.headers,
      extensions: changes.extensions ?? this.extensions,
      cause: "cause" in changes ? changes.cause : this.cause,
    });
  }

  /** Serialise to RFC 9457 Problem Details body. */
  toProblemDetail(requestId: string): ProblemDetail {
    const body: ProblemDetail = {
      type: codeToType(this.code),
      title: this.title,
      status: this.status,
      detail: this.message,
      instance: `urn:appstrate:request:${requestId}`,
      code: this.code,
      request_id: requestId,
    };
    if (this.param !== undefined) body.param = this.param;
    if (this.retryAfter !== undefined) body.retry_after = this.retryAfter;
    if (this.fieldErrors?.length) body.errors = this.fieldErrors;
    // RFC 9457 §3.2 extension members, written last and only into keys the
    // standard fields do not own. The guard is the RESERVED SET, not
    // `key in body`: an optional standard field that happens to be absent from
    // this particular problem (`param`, `errors`) would otherwise be
    // overwritable by an extension, and a client branching on `errors` cannot
    // tell a real validation list from an extension that took the name. The
    // cast is deliberate — `ProblemDetail` stays a closed shape so a typo in a
    // standard field is still a compile error.
    const extensible = body as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(this.extensions ?? {})) {
      if (RESERVED_PROBLEM_KEYS.has(key)) continue;
      extensible[key] = value;
    }
    return body;
  }
}

// ---------------------------------------------------------------------------
// Factory helpers
// ---------------------------------------------------------------------------

export function invalidRequest(detail: string, param?: string): ApiError {
  return new ApiError({
    status: 400,
    code: "invalid_request",
    title: "Invalid Request",
    detail,
    param,
  });
}

/**
 * Aggregate multiple validation errors into a single 400 response.
 * Sets `code: "validation_failed"` and populates the RFC 9457 `errors[]` array,
 * so clients can surface every problem in one round-trip. `detail` defaults to
 * a human-readable summary derived from the first entry plus a count.
 */
export function validationFailed(errors: ValidationFieldError[], detail?: string): ApiError {
  const summary =
    detail ??
    (errors.length === 0
      ? "Validation failed"
      : errors.length === 1
        ? `${errors[0]!.field}: ${errors[0]!.message}`
        : `${errors[0]!.field}: ${errors[0]!.message} (+${errors.length - 1} more)`);
  return new ApiError({
    status: 400,
    code: "validation_failed",
    title: "Validation Failed",
    detail: summary,
    errors,
  });
}

export function unauthorized(detail: string): ApiError {
  return new ApiError({
    status: 401,
    code: "unauthorized",
    title: "Unauthorized",
    detail,
  });
}

export function forbidden(detail: string): ApiError {
  return new ApiError({
    status: 403,
    code: "forbidden",
    title: "Forbidden",
    detail,
  });
}

/**
 * 405 Method Not Allowed. Sets the `Allow` response header to the list of
 * permitted methods (RFC 9110 §15.5.6 requires it), so a client learns which
 * verbs the resource accepts.
 */
export function methodNotAllowed(allowed: string[], detail?: string): ApiError {
  const methods = allowed.map((m) => m.toUpperCase());
  return new ApiError({
    status: 405,
    code: "method_not_allowed",
    title: "Method Not Allowed",
    detail: detail ?? `Method not allowed. Allowed: ${methods.join(", ")}.`,
    headers: { Allow: methods.join(", ") },
  });
}

export function notFound(detail: string): ApiError {
  return new ApiError({
    status: 404,
    code: "not_found",
    title: "Not Found",
    detail,
  });
}

export function conflict(
  code: string,
  detail: string,
  extensions?: Readonly<Record<string, unknown>>,
): ApiError {
  return new ApiError({
    status: 409,
    code,
    title: "Conflict",
    detail,
    extensions,
  });
}

export function gone(
  code: string,
  detail: string,
  extensions?: Readonly<Record<string, unknown>>,
): ApiError {
  return new ApiError({
    status: 410,
    code,
    title: "Gone",
    detail,
    extensions,
  });
}

/**
 * 403 with a distinct `storage_limit_exceeded` problem type — the org's
 * durable-storage quota (`ORG_STORAGE_QUOTA_BYTES`) would be exceeded by the
 * write. Separate from the generic `forbidden` so clients can branch on it
 * (surface a quota-upgrade prompt) rather than treating it as an authz denial.
 */
export function storageLimitExceeded(detail: string): ApiError {
  return new ApiError({
    status: 403,
    code: "storage_limit_exceeded",
    title: "Storage Limit Exceeded",
    detail,
  });
}

export function payloadTooLarge(detail: string): ApiError {
  return new ApiError({
    status: 413,
    code: "payload_too_large",
    title: "Payload Too Large",
    detail,
  });
}

/**
 * 413 with a distinct `file_count_exceeded` problem type — the number of
 * files a run may reference as input or publish as output
 * (`RUN_MAX_FILES`) would be exceeded. Mirrors the per-file 413
 * ({@link payloadTooLarge}) but branches separately so a client can tell "too
 * many files" from "one file too big".
 */
export function fileCountExceeded(detail: string): ApiError {
  return new ApiError({
    status: 413,
    code: "file_count_exceeded",
    title: "File Count Exceeded",
    detail,
  });
}

/**
 * 400 with a `checksum_mismatch` problem type — a client-declared SHA-256 did
 * not match the bytes the server actually received/streamed. Distinct code so a
 * client can retry with the correct bytes rather than treating it as a generic
 * validation error.
 */
export function checksumMismatch(detail: string): ApiError {
  return new ApiError({
    status: 400,
    code: "checksum_mismatch",
    title: "Checksum Mismatch",
    detail,
  });
}

/**
 * 429 with an `upload_staging_limit_exceeded` problem type — the acting
 * principal already holds the maximum number of ACTIVE (unconsumed, unexpired)
 * staged uploads (`UPLOAD_MAX_ACTIVE_PER_ACTOR`). A budget/back-pressure signal,
 * not an authz denial, so it is a 429 the client can retry after consuming or
 * letting an upload expire.
 */
export function uploadStagingLimitExceeded(detail: string): ApiError {
  return new ApiError({
    status: 429,
    code: "upload_staging_limit_exceeded",
    title: "Upload Staging Limit Exceeded",
    detail,
  });
}

export function internalError(): ApiError {
  return new ApiError({
    status: 500,
    code: "internal_error",
    title: "Internal Error",
    detail: "An internal error occurred",
  });
}

export function badGateway(
  detail: string,
  extensions?: Readonly<Record<string, unknown>>,
): ApiError {
  return new ApiError({
    status: 502,
    code: "bad_gateway",
    title: "Bad Gateway",
    detail,
    extensions,
  });
}

export function systemEntityForbidden(type: string, id: string, verb = "modify"): ApiError {
  return new ApiError({
    status: 403,
    code: "operation_not_allowed",
    title: "Forbidden",
    detail: `Cannot ${verb} built-in ${type} '${id}'`,
  });
}

// ---------------------------------------------------------------------------
// Validation helper
// ---------------------------------------------------------------------------

import type { z } from "zod";

/**
 * Closed set of public field-error codes. We deliberately do NOT propagate
 * raw Zod codes (which are internal to the validation library and may change
 * between major versions) — instead every Zod issue is mapped to one of
 * these stable codes. Clients can safely branch on them.
 */
export type FieldErrorCode =
  | "required"
  | "invalid_type"
  | "invalid_format"
  | "out_of_range"
  | "unknown_field"
  | "invalid_value"
  | "invalid_union"
  | "invalid_key"
  | "invalid_element"
  | "invalid_request";

function mapZodCode(issue: z.core.$ZodIssue): FieldErrorCode {
  // A missing field is an issue whose own `input` is `undefined`, whatever the
  // code (`invalid_type`, `invalid_value` for an enum/literal, `invalid_union`).
  // Zod 4 only sets `input` under `reportInput: true`.
  if ("input" in issue && issue.input === undefined) {
    return "required";
  }
  switch (issue.code) {
    case "invalid_type":
      return "invalid_type";
    case "too_big":
    case "too_small":
    case "not_multiple_of":
      return "out_of_range";
    case "invalid_format":
      return "invalid_format";
    case "unrecognized_keys":
      return "unknown_field";
    case "invalid_union":
      return "invalid_union";
    case "invalid_key":
      return "invalid_key";
    case "invalid_element":
      return "invalid_element";
    case "invalid_value":
    case "custom":
      return "invalid_value";
    default:
      return "invalid_request";
  }
}

/**
 * Render a path segment array using bracket notation for numeric indices
 * (`items[0].name`) so consumers can disambiguate array indices from string
 * keys that happen to be all-digits. Mirrors Stripe's `param` convention.
 *
 * Exported because the same convention has to hold outside the RFC 9457
 * `errors[]` pointers: the platform's boot-time env validators render Zod paths
 * into their fail-fast messages too (`apps/api/src/lib/zod-format.ts`), and a
 * second renderer there would print `clients.0.auth_key` for the shape this one
 * prints as `clients[0].auth_key`.
 */
export function renderFieldPath(path: readonly PropertyKey[]): string {
  let out = "";
  for (const seg of path) {
    if (typeof seg === "number" || (typeof seg === "string" && /^\d+$/.test(seg))) {
      out += `[${seg}]`;
    } else {
      out += out === "" ? String(seg) : `.${String(seg)}`;
    }
  }
  return out;
}

/**
 * Convert Zod issues to the RFC 9457 `errors[]` entries we expose to clients.
 *
 * The Zod issue path fully identifies the offending field. `fallbackField` is
 * only used when Zod reports an empty path (i.e. the root body failed before
 * any key could be inspected) — it matches the historical semantic of
 * `parseBody`'s third argument, which named the primary field being parsed.
 * Concatenating the fallback with the Zod path would double-up names
 * (`"apiKey.apiKey"`) for every parseBody caller, so we deliberately don't.
 *
 * When neither a path nor a fallback is available the field defaults to
 * `"body"` rather than the empty string, so clients always receive a usable
 * pointer.
 *
 * The `required` code needs issues parsed with `reportInput: true` (as
 * `parseBody` does); otherwise a missing field keeps its Zod-derived code.
 *
 * `unrecognized_keys` is the one issue that does NOT name its field through
 * `path`: Zod reports the container's path (EMPTY for a top-level body) and
 * puts the offending names in `issue.keys`. Routing it through the generic
 * branch therefore blamed `fallbackField` — so `POST /packages/import-github`
 * (`param: "url"`) answered `field: "url"` for a body whose `url` was
 * perfectly valid, naming the one field the client got right.
 * Each unrecognized key gets its OWN entry, appended to the container path, so
 * `{ extra, other }` yields two actionable pointers instead of one ambiguous
 * combined message.
 */
export function zodIssuesToFieldErrors(
  issues: readonly z.core.$ZodIssue[],
  fallbackField?: string,
): ValidationFieldError[] {
  return issues.flatMap((issue) => {
    if (issue.code === "unrecognized_keys" && issue.keys.length > 0) {
      const single = issue.keys.length === 1;
      return issue.keys.map((key) => ({
        field: renderFieldPath([...issue.path, key]),
        code: mapZodCode(issue),
        // One key: Zod's own message already names exactly that key, so it is
        // reused verbatim. Several: the combined message lists them all, which
        // would repeat every key on every entry — render the per-key form in
        // Zod's own spelling instead.
        message: single ? issue.message : `Unrecognized key: ${JSON.stringify(key)}`,
      }));
    }
    const path = renderFieldPath(issue.path);
    const field = path || fallbackField || "body";
    return [{ field, code: mapZodCode(issue), message: issue.message }];
  });
}

/**
 * Parse a request body with a Zod schema. On failure throws a 400 with every
 * issue populated in `errors[]` so clients receive all problems in one call.
 * The optional `param` is a fallback used when Zod reports an empty path —
 * never as a prefix on top of a resolved path, and never for an
 * `unrecognized_keys` issue, which names its own field (see
 * {@link zodIssuesToFieldErrors}).
 */
export function parseBody<T extends z.ZodType>(
  schema: T,
  body: unknown,
  param?: string,
): z.output<T> {
  const parsed = schema.safeParse(body, { reportInput: true });
  if (!parsed.success) {
    throw validationFailed(zodIssuesToFieldErrors(parsed.error.issues, param));
  }
  return parsed.data;
}
