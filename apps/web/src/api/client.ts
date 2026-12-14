// SPDX-License-Identifier: Apache-2.0

/**
 * Typed API client, generated from the OpenAPI spec (`schema.d.ts`).
 *
 * - `client` (openapi-fetch): paths, params, request bodies, and response
 *   shapes are checked against the spec at compile time.
 * - `$api` (openapi-react-query): typed `useQuery`/`useMutation`/`queryOptions`
 *   wrappers around the same client, with automatic query keys.
 *
 * Middleware injects platform context and normalizes errors:
 * - `X-Org-Id` / `X-Space-Id` headers a request does not set itself, read from the
 *   address (`lib/request-scope.ts`, via `lib/scoping-headers.ts`)
 * - a non-2xx answer to a request that carried a role preview ends the preview
 *   when the persona itself was refused (`lib/view-as-refusal.ts`)
 * - a 401 resyncs the session and a 403/404 re-reads the caller's permissions
 *   (`lib/stale-authority.ts`), so neither is shown as an empty screen
 * - a successful write the server says it echoes (`Appstrate-Echo: request_done`) resolves only
 *   once its echo on the change feed is applied (`lib/change-feed.ts`): the write says nothing
 *   to the cache itself, the database's announcement does
 * - non-2xx responses throw `ApiError` (RFC 9457 problem details), so React
 *   Query errors are `instanceof ApiError` with `code`/`status`/`requestId`.
 *   Note: because errors are thrown, the `{ error }` branch of direct
 *   `client.GET(...)` calls is never populated — always use try/catch.
 */
import createFetchClient, { type Middleware } from "openapi-fetch";
import createReactQueryClient from "openapi-react-query";
import type { components, paths } from "./schema";
import { ApiError } from "./errors";
import { applyScopingHeaders, buildScopingHeaders } from "../lib/scoping-headers";
import { noteViewAsRefusal } from "../lib/view-as-refusal";
import { noteStaleAuthority } from "../lib/stale-authority";
import { awaitOwnEcho, writeFrames, type FeedFrame } from "../lib/change-feed";

type ProblemDetail = components["schemas"]["ProblemDetail"];

const PATH_PARAM_RE = /\{[^{}]+\}/g;

/**
 * Path params that carry a full scoped package id (`@scope/name`) in a SINGLE
 * param — their internal `/` is a real route separator and must stay literal
 * (Hono `:packageId{@[^/]+/[^/]+}` routes; `%2F` never matches). Each `@scope`
 * and `name` segment is encoded individually with the `@` kept literal.
 */
const SCOPED_PACKAGE_ID_PARAMS = new Set(["packageId", "agentPackageId", "integrationPackageId"]);

/**
 * Path params that carry a bare scope segment (`@scope`) — the leading `@`
 * must stay literal (Hono `:scope{@[^/]+}` routes; `%40scope` never matches).
 */
const SCOPE_SEGMENT_PARAMS = new Set(["scope"]);

/**
 * Path serializer mirroring openapi-fetch's default (simple style, the only
 * style this spec uses) with two API-mandated deviations — Hono's regex routes
 * match the RAW path, so percent-encoding these 404s. The deviations are keyed
 * on the PARAM NAME (not the value shape): only package-id / scope params relax
 * encoding, so an arbitrary value that happens to start with `@` or contain `/`
 * in some other param is still faithfully percent-encoded.
 */
export function pathSerializer(pathname: string, pathParams: Record<string, unknown>): string {
  let next = pathname;
  for (const match of pathname.match(PATH_PARAM_RE) ?? []) {
    const paramName = match.slice(1, -1);
    const value = pathParams[paramName];
    if (value === undefined || value === null) continue;
    const raw = String(value);
    let encoded: string;
    if (SCOPED_PACKAGE_ID_PARAMS.has(paramName)) {
      encoded = raw.split("/").map(encodeSegment).join("/");
    } else if (SCOPE_SEGMENT_PARAMS.has(paramName)) {
      encoded = encodeSegment(raw);
    } else {
      encoded = encodeURIComponent(raw);
    }
    next = next.replace(match, encoded);
  }
  return next;
}

function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).split("%40").join("@");
}

const orgContext: Middleware = {
  onRequest({ request }) {
    applyScopingHeaders(request.headers, buildScopingHeaders());
    return request;
  },
};

/**
 * Normalizes a non-2xx response into the error the caller sees. A body with an
 * RFC 9457 `code` becomes an `ApiError` carrying the problem details; anything
 * else (an HTML error page, a bare status) degrades to a plain `Error` whose
 * message is the `detail`, the `statusText`, or the status itself — never an
 * unhelpful parse failure.
 */
export async function toApiError(response: Response): Promise<Error> {
  const body: Partial<ProblemDetail> = await response
    .clone()
    .json()
    .catch(() => ({ detail: response.statusText }));
  if (body.code) {
    const {
      type: _type,
      title: _title,
      status: _status,
      detail,
      instance: _instance,
      code,
      request_id,
      param,
      retry_after: _retryAfter,
      errors,
      ...extensions
    } = body;
    return new ApiError(
      code,
      detail || `API Error: ${response.status}`,
      response.status,
      errors,
      Object.keys(extensions).length > 0 ? extensions : undefined,
      request_id,
      param,
    );
  }
  return new Error(body.detail || `API Error: ${response.status}`);
}

/** The header by which the server says it announces this write's end on the change feed. */
const ECHO_HEADER = "Appstrate-Echo";

/**
 * A non-2xx answer becomes the thrown error, after the shell-wide reactions to a refusal; a
 * write resolves once its echo (when the server promises one) and the resources its path names
 * (`written`) are applied to the cache.
 */
async function rejectProblem(
  request: Request,
  response: Response,
  written: () => readonly FeedFrame[] = () => [],
): Promise<Response> {
  if (response.ok) {
    const echoed = response.headers.get(ECHO_HEADER) === "request_done";
    await awaitOwnEcho(
      echoed ? response.headers.get("Request-Id") : null,
      MUTATING_METHODS.has(request.method) ? written() : [],
    );
    return response;
  }
  // Before the throw, and for every route: a refused role preview must end
  // the preview wherever it is noticed, not only on the org listing.
  await noteViewAsRefusal(request.headers, response);
  noteStaleAuthority(request, response);
  throw await toApiError(response);
}

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const problemDetailErrors: Middleware = {
  onResponse: ({ request, response, schemaPath, params }) =>
    rejectProblem(request, response, () =>
      writeFrames(request.method, schemaPath, params.path, request.headers.get("X-Org-Id")),
    ),
};

/**
 * A request the typed client cannot express (a module's dynamic path, a streaming body), with
 * the typed client's contract: credentials and scoping headers added, and a non-2xx answer
 * thrown as {@link ApiError}. The response body stays unread.
 */
export async function fetchOrThrow(path: string, init?: RequestInit): Promise<Response> {
  const request = new Request(path, { credentials: "include", ...init });
  applyScopingHeaders(request.headers, buildScopingHeaders());
  return rejectProblem(request, await fetch(request));
}

/**
 * How an array query parameter goes on the wire: comma-separated under one key
 * (`status=failed,timeout`), the `style: form, explode: false` every array query
 * parameter of the spec declares. openapi-fetch does not read the spec at run
 * time and defaults to repeated keys.
 */
export const QUERY_SERIALIZER = { array: { style: "form", explode: false } } as const;

/**
 * Raw typed fetch client. Spec paths already include the `/api` prefix, so
 * no baseUrl is needed — requests stay same-origin.
 */
export const client = createFetchClient<paths>({
  credentials: "include",
  pathSerializer,
  querySerializer: QUERY_SERIALIZER,
});
client.use(orgContext, problemDetailErrors);

/** Typed React Query bindings: `$api.useQuery("get", "/api/end-users", ...)`. */
export const $api = createReactQueryClient(client);

export { ApiError } from "./errors";
export type { components, paths } from "./schema";
