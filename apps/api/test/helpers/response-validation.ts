// SPDX-License-Identifier: Apache-2.0

/**
 * Global response-validation middleware for the test harness.
 *
 * Wired into `getTestApp()` so EVERY exchange of EVERY test is held against its OpenAPI operation,
 * turning the whole suite into a contract gate. This catches the drift class the static
 * `verify-openapi` gate structurally cannot reach: a field the spec marks required that the
 * handler can omit on some path, an undeclared field, status, media type or query parameter.
 *
 * What it checks, on a request path that maps to an operation (anything else is skipped, e.g.
 * `/invite` or a module's public pages):
 *   - The status is declared, whatever the body. A refusal a request-level middleware answers
 *     (`REQUEST_LEVEL_PROBLEMS`) is documented once in the API description, never per operation.
 *   - The body's media type is one the status declares.
 *   - An `application/json` body matches its schema: no missing required field, no undeclared one.
 *     `application/problem+json` bodies are covered by their own tests.
 *   - A request answered 2xx is one the operation declares: its query parameters, the media type
 *     of its body and, in `application/json`, the body itself. Otherwise the server reads what the
 *     spec does not say, or ignores what the client asked.
 *   - A response a proxy relays from its upstream (`Proxy-Status: …; received-status=<n>`) is the
 *     upstream's, not a platform contract: a non-2xx one, or one whose status the operation does
 *     not list, is checked against the operation's documented `default` response.
 *
 * On a breach the middleware THROWS. The error surfaces through the app's `onError` handler as a
 * 500, failing the test fail-closed with a `[response-contract]` message naming the operation and
 * the exact drift.
 *
 * Schemas and path matchers are precompiled once at middleware construction, so
 * per-response cost is a regex scan + a cached AJV `validate()` call.
 */
import type { MiddlewareHandler } from "hono";
import { isRelayedResponse } from "../../src/lib/proxy-status.ts";
import { isRequestLevelProblem } from "../../src/openapi/request-level-problems.ts";
import { createOpenApiValidator } from "./openapi-validator.ts";

type Content = Record<string, { schema?: unknown }>;

interface SpecOperation {
  parameters?: unknown[];
  requestBody?: unknown;
  responses?: Record<string, unknown>;
}

interface SpecLike {
  paths: Record<string, Record<string, unknown>>;
}

interface PathMatcher {
  /** Original spec path template, e.g. "/api/agents/{scope}/{name}". */
  specPath: string;
  /** Compiled regex matching a concrete request path. */
  regex: RegExp;
  /** Count of literal (non-`{param}`) segments — higher = more specific. */
  specificity: number;
  /** Lowercased HTTP methods this path declares operations for. */
  methods: Set<string>;
}

/** What an operation declares of one body: its request's, or the response's of one status. */
interface DeclaredBody {
  mediaTypes: string[];
  /** Validates an `application/json` body; `null` when the spec leaves it opaque. */
  validateJson:
    ((body: unknown) => { valid: boolean; errors: string[]; extraFields: string[] }) | null;
}

const mediaTypeOf = (headers: Headers) =>
  (headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();

/**
 * Operations whose schema is what a client must send, while the server takes a body that breaks it:
 * the end of a run is recorded whatever its runner's version (`RunResultSchema`).
 */
const TOLERANT_OF_ITS_BODY = new Set(["/api/runs/{id}/events/finalize"]);

const hasBody = async (res: Response) => (await res.clone().text()) !== "";

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);

// A param that carries a full `@scope/name` package id is a SINGLE template param that spans TWO
// request segments (a literal `/` inside it, kept verbatim by `encodePackageIdPath`; Hono matches
// it via `:packageId{@[^/]+/[^/]+}`). As a single-segment `[^/]+` the matcher would match no
// package-scoped path (e.g. `/api/integrations/@my/gmail/...`) and silently SKIP the whole
// surface. One optional extra segment matches both `@scope/name` and a bare id. (The
// `{scope}`+`{name}` two-param shape already matches natively.)
const PACKAGE_ID_PARAM = /^\{(?:[a-z]\w*)?[pP]ackageId\}$/;

function buildPathMatchers(spec: SpecLike): PathMatcher[] {
  const matchers: PathMatcher[] = [];
  for (const [specPath, operations] of Object.entries(spec.paths)) {
    const segments = specPath.split("/");
    const pattern = segments
      .map((seg) => {
        if (!/^\{.+\}$/.test(seg)) return escapeRegex(seg);
        return PACKAGE_ID_PARAM.test(seg) ? "[^/]+(?:/[^/]+)?" : "[^/]+";
      })
      .join("/");
    const specificity = segments.filter((seg) => !/^\{.+\}$/.test(seg)).length;
    const methods = new Set(
      Object.keys(operations)
        .map((m) => m.toLowerCase())
        .filter((m) => HTTP_METHODS.has(m)),
    );
    matchers.push({ specPath, regex: new RegExp(`^${pattern}$`), specificity, methods });
  }
  // Most-specific first so `/api/runs/inline` wins over `/api/runs/{id}`.
  matchers.sort((a, b) => b.specificity - a.specificity);
  return matchers;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function createResponseValidationMiddleware(spec: unknown): MiddlewareHandler {
  const { resolve, dereference, validateResponse } = createOpenApiValidator(spec);
  const paths = (spec as SpecLike).paths;
  const matchers = buildPathMatchers(spec as SpecLike);
  const declaredBodies = new Map<string, DeclaredBody | null>();
  const declaredQuery = new Map<string, Set<string>>();

  const operationOf = (specPath: string, method: string) =>
    paths[specPath]![method] as SpecOperation;

  /**
   * The body an operation declares, of its request (`"request"`) or of the response of a status;
   * `null` when it declares no such request or response.
   */
  function declaredFor(specPath: string, method: string, of: string): DeclaredBody | null {
    const key = `${method} ${specPath} ${of}`;
    const hit = declaredBodies.get(key);
    if (hit !== undefined) return hit;
    const operation = operationOf(specPath, method);
    const raw = of === "request" ? operation.requestBody : operation.responses?.[of];
    let declared: DeclaredBody | null = null;
    if (raw !== undefined) {
      const { content = {} } = resolve(raw) as { content?: Content };
      const schema = content["application/json"]?.schema;
      const json = schema === undefined ? null : dereference(schema);
      declared = {
        mediaTypes: Object.keys(content),
        validateJson: json === null ? null : (body) => validateResponse(body, json),
      };
    }
    declaredBodies.set(key, declared);
    return declared;
  }

  function queryOf(specPath: string, method: string): Set<string> {
    const key = `${method} ${specPath}`;
    let names = declaredQuery.get(key);
    if (!names) {
      const shared = (paths[specPath]!.parameters as unknown[] | undefined) ?? [];
      const own = operationOf(specPath, method).parameters ?? [];
      const parameters = [...shared, ...own].map((p) => resolve(p) as { in: string; name: string });
      names = new Set(parameters.filter((p) => p.in === "query").map((p) => p.name));
      declaredQuery.set(key, names);
    }
    return names;
  }

  function matchSpecPath(reqPath: string, method: string): string | null {
    for (const m of matchers) {
      if (m.methods.has(method) && m.regex.test(reqPath)) return m.specPath;
    }
    return null;
  }

  /** What `body` breaks of a declared schema, `null` when nothing. */
  function violation(declared: DeclaredBody, body: unknown): string | null {
    const result = declared.validateJson!(body);
    if (result.valid && result.extraFields.length === 0) return null;
    const extra = result.extraFields.map((f) => `undeclared field "${f}"`);
    return [...result.errors, ...extra].join("; ");
  }

  const accepts = (declared: DeclaredBody, mediaType: string) =>
    declared.mediaTypes.includes(mediaType) || declared.mediaTypes.includes("*/*");

  return async (c, next) => {
    const method = c.req.method.toLowerCase();
    const url = new URL(c.req.url);
    const specPath = matchSpecPath(url.pathname, method);
    if (!specPath) return next(); // undocumented surface (invite, module pages)

    // Copied ahead of the handler, which consumes the body; read once it has answered.
    const sentType = c.req.raw.body ? mediaTypeOf(c.req.raw.headers) : "";
    const sent = sentType === "application/json" ? c.req.raw.clone() : null;

    await next();

    const res = c.res;
    if (!res) return;
    const breach = (what: string) =>
      new Error(`[response-contract] ${method.toUpperCase()} ${specPath} ${what}`);
    const mediaType = mediaTypeOf(res.headers);
    const isProblem = mediaType === "application/problem+json";

    // A problem document is the platform's own account of what the upstream answered.
    const relayed = isRelayedResponse(res.headers) && !isProblem;
    const status = relayed && res.status >= 300 ? "default" : String(res.status);
    let declared = declaredFor(specPath, method, status);
    if (relayed && !declared) declared = declaredFor(specPath, method, "default");

    if (!declared) {
      const code = isProblem ? ((await res.clone().json()) as { code?: unknown }).code : undefined;
      // Whatever its shape, a 500 is the server failing: Better Auth answers its own with no body.
      if (res.status === 500 || isRequestLevelProblem(res.status, code)) return;
      // `judgeAgain` (`routes/responses.ts`) asks a retrieve for its verdict alone: no client gets it.
      if (specPath === "/api/responses/{id}" && res.status === 204) return;
      throw breach(
        `returned ${res.status}${code ? ` \`${code}\`` : ""}, a status not declared for the operation.`,
      );
    }

    if (res.ok) {
      const known = queryOf(specPath, method);
      const unknown = [...new Set(url.searchParams.keys())].filter((name) => !known.has(name));
      if (unknown.length > 0) {
        throw breach(`answered ${res.status} to undeclared query parameter(s): ${unknown}.`);
      }
      const request = declaredFor(specPath, method, "request");
      if (sentType !== "" && !(request && accepts(request, sentType))) {
        throw breach(`answered ${res.status} to a \`${sentType}\` body it does not declare.`);
      }
      if (sent && request?.validateJson && !TOLERANT_OF_ITS_BODY.has(specPath)) {
        const text = await sent.text();
        const problems = text === "" ? null : violation(request, JSON.parse(text));
        if (problems) {
          throw breach(`answered ${res.status} to a body its schema refuses: ${problems}`);
        }
      }
    }

    // An upstream's media type is its own, and nothing reads the body of a redirect.
    const redirects = res.status >= 300 && res.status < 400;
    const typed = mediaType !== "" && (declared.mediaTypes.length > 0 || (await hasBody(res)));
    if (!relayed && !redirects && typed && !accepts(declared, mediaType)) {
      throw breach(
        `-> ${status} is \`${mediaType}\`, not a media type it declares ` +
          `(${declared.mediaTypes.join(", ") || "none"}).`,
      );
    }

    if (mediaType !== "application/json" || !declared.validateJson) return;

    // A client that left has its answer cut: nobody reads what remains.
    const text = await res
      .clone()
      .text()
      .catch(() => null);
    if (text === null || c.req.raw.signal.aborted) return;
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw breach(`-> ${status} declares an application/json body but emitted unparseable JSON.`);
    }
    const problems = violation(declared, body);
    if (problems) throw breach(`-> ${status} body violates its OpenAPI schema: ${problems}`);
  };
}
