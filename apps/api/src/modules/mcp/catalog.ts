// SPDX-License-Identifier: Apache-2.0

/**
 * Operation catalog — the MCP tool material: the operations `registerPlatformApp`
 * joined onto their routes' guards, so the index and tools read the enforcing table.
 */

import type { Tool } from "@appstrate/mcp-transport";
import { getPlatformOperations, type PlatformOperations } from "../../lib/platform-app.ts";
import { isGranted, type RouteRequirement } from "../../lib/route-requirements.ts";
import type { OperationSpaceScope } from "../../lib/operation-space.ts";
import { isResponsesPath } from "../../services/responses/error.ts";
export type { OperationSpaceScope } from "../../lib/operation-space.ts";

/** Minimal shape of an OpenAPI operation node we depend on. */
interface OperationNode {
  operationId?: string;
  summary?: string;
  description?: string;
  tags?: string[];
  parameters?: unknown;
  requestBody?: unknown;
  responses?: unknown;
}

export interface CatalogOperation {
  operationId: string;
  /** Upper-case HTTP method. */
  method: string;
  pathTemplate: string;
  tags: string[];
  summary: string;
  description: string;
  pathParams: string[];
  /** Names of OpenAPI `in: header` parameters this operation declares. */
  headerParams: string[];
  /** Form-style array parameters sent in one comma-separated query value. */
  csvQueryParams: Set<string>;
  requirement: RouteRequirement;
  /** The REST route’s registered space contract. */
  spaceScope: OperationSpaceScope;
  /** Raw OpenAPI operation node (for `describe`). */
  operation: OperationNode;
}

interface OperationCatalog {
  operations: Map<string, CatalogOperation>;
  /** Component schemas, for resolving `$ref`s in `describe`. */
  componentSchemas: Record<string, unknown>;
}

/** Keyed on the registration, so registering another app re-derives it. */
const catalogs = new WeakMap<PlatformOperations, OperationCatalog>();

const PATH_PARAM_RE = /\{([^}]+)\}/g;

function extractPathParams(pathTemplate: string): string[] {
  const names: string[] = [];
  for (const match of pathTemplate.matchAll(PATH_PARAM_RE)) {
    if (match[1]) names.push(match[1]);
  }
  return names;
}

/**
 * Names of `in: header` parameters declared by an operation. Lets
 * invoke_operation route a value the model supplied (in any bag) to a real
 * request header — e.g. a conditional read's `If-None-Match`. Auth-context
 * headers are never sourced from here.
 */
function extractHeaderParams(node: OperationNode): string[] {
  const params = node.parameters;
  if (!Array.isArray(params)) return [];
  const names: string[] = [];
  for (const p of params) {
    if (typeof p === "object" && p !== null) {
      const param = p as { in?: unknown; name?: unknown };
      if (param.in === "header" && typeof param.name === "string") names.push(param.name);
    }
  }
  return names;
}

/** The credential proxy's route: kept out of the catalog, dispatched to by `call_integration_tool` alone. */
export const CREDENTIAL_PROXY_PATH = "/api/credential-proxy/proxy";

/** The integration tool routes: kept out of the catalog, dispatched to by `call_integration_tool` and the `integration_tool` kind of `search` and `describe` alone. */
export const INTEGRATION_TOOLS_PATH = "/api/credential-proxy/tools";
export const REMOTE_TOOLS_CALL_PATH = "/api/credential-proxy/tools/call";

/** The writes of a space's and the organization's tool policy: a person's decision on the dashboard, never an operation. */
const TOOL_POLICY_WRITE_PREFIXES = [
  "/api/integrations/{packageId}/tool-policy/",
  "/api/org-integrations/{scope}/{name}/tool-policy/",
] as const;

/**
 * The writes of a space's connection requests: a person's act on the dashboard, never an
 * operation. Method and path, since the path's reads and `/decline` stay operations.
 */
const CONNECTION_REQUEST_WRITES: ReadonlySet<string> = new Set([
  "POST /api/connection-requests",
  "DELETE /api/connection-requests/{id}",
]);

/** The invitations waiting for an account and the doors that answer one: answering them is a person's click on the dashboard. */
const PENDING_INVITATIONS_PATHS: ReadonlySet<string> = new Set([
  "/api/me/invitations",
  "/api/me/invitations/{id}/accept",
  "/api/me/invitations/{id}/decline",
]);

/** What a person does with the name of their exchange with an agent. */
const CONVERSATIONS_PATH_PREFIX = "/api/conversations/";

/** The served-skill routes of the package API, which `appstrate code sync` reads. */
const SERVED_SKILLS_PATHS: ReadonlySet<string> = new Set([
  "/api/packages/skills/served",
  "/api/packages/skills/served/archive",
]);

/** The run MCP server's mount: an MCP transport, driven by the host of a remote run. */
const RUN_TOOLS_MCP_PATHS: ReadonlySet<string> = new Set(["/api/runs/{id}/mcp"]);

/** A person's page on their own assistant: it proposes a change in a conversation, they apply it. */
const ASSISTANT_PATH_PREFIX = "/api/orgs/{orgId}/assistant";

/** The conversations with it: only their person opens one, or writes in it. */
const CHAT_PATH_PREFIX = "/api/orgs/{orgId}/chat";

/**
 * Kept out of the catalog: the MCP module's own routes and the transport's RFC
 * 9728 well-known (no recursive self-invocation), the run MCP server (a transport
 * for the process executing a run, not an operation), the Responses API, the served-skill
 * routes (the endpoint serves skills through the Skills extension, not as
 * operations), the spec document and its viewer, which `describe`
 * already serves piecewise, and the credential proxy and its tool routes, which
 * `call_integration_tool` and the `integration_tool` kind of `search` and `describe`
 * alone reach (`integration-tools.ts`), and the writes of a space's or the organization's tool policy,
 * the page of a person's own assistant and their conversations with it, the naming of those they hold
 * with agents, and the creation and cancellation of connection requests and the listing of an
 * account's pending invitations and their decline, which only the dashboard's own session makes
 * (`requireDashboardSession` refuses them here regardless; kept out of the catalog for
 * discoverability).
 */
function isExcludedOperation(method: string, pathTemplate: string): boolean {
  return (
    CONNECTION_REQUEST_WRITES.has(`${method} ${pathTemplate}`) ||
    pathTemplate.startsWith("/api/mcp/") ||
    RUN_TOOLS_MCP_PATHS.has(pathTemplate) ||
    // A second wire format over the runs: a model is offered `start_run` and the run operations.
    isResponsesPath(pathTemplate) ||
    SERVED_SKILLS_PATHS.has(pathTemplate) ||
    pathTemplate.startsWith("/.well-known/oauth-protected-resource") ||
    pathTemplate === "/api/openapi.json" ||
    pathTemplate === "/api/docs" ||
    pathTemplate === CREDENTIAL_PROXY_PATH ||
    pathTemplate === INTEGRATION_TOOLS_PATH ||
    pathTemplate === REMOTE_TOOLS_CALL_PATH ||
    PENDING_INVITATIONS_PATHS.has(pathTemplate) ||
    pathTemplate.startsWith(ASSISTANT_PATH_PREFIX) ||
    pathTemplate.startsWith(CHAT_PATH_PREFIX) ||
    pathTemplate.startsWith(CONVERSATIONS_PATH_PREFIX) ||
    TOOL_POLICY_WRITE_PREFIXES.some((prefix) => pathTemplate.startsWith(prefix))
  );
}

export function getCatalog(): OperationCatalog {
  const source = getPlatformOperations();
  let catalog = catalogs.get(source);
  if (!catalog) {
    catalog = buildCatalog(source);
    catalogs.set(source, catalog);
  }
  return catalog;
}

/** Inline OpenAPI Reference Objects while keeping JSON Schema refs in the returned schema table. */
function resolveOperationRefs(
  node: unknown,
  components: Record<string, unknown>,
  seen = new Set<string>(),
): unknown {
  if (Array.isArray(node)) return node.map((item) => resolveOperationRefs(item, components, seen));
  if (!node || typeof node !== "object") return node;
  const { $ref, ...siblings } = node as Record<string, unknown>;
  if (typeof $ref === "string" && !seen.has($ref)) {
    const match = /^#\/components\/(parameters|responses|requestBodies|headers)\/([^/]+)$/.exec(
      $ref,
    );
    if (match) {
      const entries = components[match[1]!] as Record<string, unknown> | undefined;
      const target = entries?.[match[2]!];
      if (target && typeof target === "object")
        return resolveOperationRefs(
          { ...target, ...siblings },
          components,
          new Set([...seen, $ref]),
        );
    }
  }
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => [
      key,
      resolveOperationRefs(value, components, seen),
    ]),
  );
}

function buildCatalog(source: PlatformOperations): OperationCatalog {
  const operations = new Map<string, CatalogOperation>();
  for (const {
    operationId,
    method,
    pathTemplate,
    node,
    requirement,
    spaceScope,
  } of source.operations) {
    if (isExcludedOperation(method, pathTemplate)) continue;
    const operation = resolveOperationRefs(node, source.spec.components) as OperationNode;
    operations.set(operationId, {
      operationId,
      method,
      pathTemplate,
      tags: Array.isArray(operation.tags)
        ? operation.tags.filter((t) => typeof t === "string")
        : [],
      summary: typeof operation.summary === "string" ? operation.summary : "",
      description: typeof operation.description === "string" ? operation.description : "",
      pathParams: extractPathParams(pathTemplate),
      headerParams: extractHeaderParams(operation),
      csvQueryParams: new Set(
        Array.isArray(operation.parameters)
          ? operation.parameters
              .filter(
                (p) =>
                  p?.in === "query" &&
                  p.explode === false &&
                  (p.style ?? "form") === "form" &&
                  p.schema?.type === "array",
              )
              .map((p) => p.name as string)
          : [],
      ),
      requirement,
      spaceScope,
      operation,
    });
  }
  const componentSchemas = (source.spec.components?.schemas ?? {}) as Record<string, unknown>;
  return { operations, componentSchemas };
}

/** `ceiling`: the delegated credential's scopes (`c.get("scopeCeiling")`), `undefined` for a session. */
export function operationGranted(
  op: CatalogOperation,
  permissions: ReadonlySet<string>,
  ceiling: ReadonlySet<string> | undefined,
): boolean {
  return isGranted(op.requirement, permissions, ceiling);
}

/**
 * {@link operationGranted} for an operation the code names. An unknown id is a
 * rename this code did not follow — a programming error, never a denial.
 */
export function operationIdGranted(
  operationId: string,
  permissions: ReadonlySet<string>,
  ceiling: ReadonlySet<string> | undefined,
): boolean {
  const op = getCatalog().operations.get(operationId);
  if (!op) throw new Error(`Catalog has no \`${operationId}\` operation`);
  return operationGranted(op, permissions, ceiling);
}

/**
 * The operations this caller may invoke, one line of operationIds per tag. The
 * filter is context reduction, not a security boundary: the dispatched route
 * re-enforces RBAC on every call.
 */
export function buildOperationIndex(
  permissions: ReadonlySet<string>,
  ceiling: ReadonlySet<string> | undefined,
): string {
  const { operations } = getCatalog();
  return indexByTag(
    [...operations.values()].filter((op) => operationGranted(op, permissions, ceiling)),
  );
}

/**
 * The index of an org-wide connection, ranked by tag exactly as
 * {@link buildOperationIndex}: one grouping, whatever the spaces. An operation
 * granted in only some reachable spaces carries their IDs after its id
 * (`createAgent [spc_a, spc_b]`); one granted everywhere carries nothing, so the
 * index is the pinned one when the roles agree. With `names` off,
 * none carries any: `describe` and a refusal say where one is granted.
 */
export function buildOrgWideOperationIndex(
  spaces: ReadonlyArray<{ id: string; permissions: ReadonlySet<string> }>,
  ceiling: ReadonlySet<string> | undefined,
  names = true,
): string {
  const { operations } = getCatalog();
  const where = new Map<string, string[]>();
  for (const op of operations.values()) {
    const ids = spaces.filter((s) => operationGranted(op, s.permissions, ceiling)).map((s) => s.id);
    if (ids.length > 0) where.set(op.operationId, ids);
  }
  return indexByTag(
    [...operations.values()].filter((op) => where.has(op.operationId)),
    (id) => {
      const ids = where.get(id)!;
      return !names || ids.length === spaces.length ? id : `${id} [${ids.join(", ")}]`;
    },
  );
}

function indexByTag(ops: CatalogOperation[], label: (id: string) => string = (id) => id): string {
  const byTag = new Map<string, string[]>();
  for (const op of ops) {
    const tag = op.tags[0] ?? "Other";
    // operationId only: summaries would cost several KB on every uncached turn.
    (byTag.get(tag) ?? byTag.set(tag, []).get(tag)!).push(op.operationId);
  }
  return [...byTag.keys()]
    .sort()
    .map((tag) => `## ${tag}\n${byTag.get(tag)!.sort().map(label).join(", ")}`)
    .join("\n\n");
}

const SCHEMA_REF_PREFIX = "#/components/schemas/";

/** Every component schema reachable from `root` via `$ref`, for describe to inline. */
export function collectReferencedSchemas(
  root: unknown,
  componentSchemas: Record<string, unknown>,
): Record<string, unknown> {
  const resolved: Record<string, unknown> = {};
  const queue: unknown[] = [root];

  while (queue.length > 0) {
    const node = queue.shift();
    if (Array.isArray(node)) {
      for (const item of node) queue.push(item);
      continue;
    }
    if (typeof node !== "object" || node === null) continue;
    for (const [key, value] of Object.entries(node)) {
      if (key === "$ref" && typeof value === "string" && value.startsWith(SCHEMA_REF_PREFIX)) {
        const name = value.slice(SCHEMA_REF_PREFIX.length);
        if (!(name in resolved) && name in componentSchemas) {
          resolved[name] = componentSchemas[name];
          queue.push(componentSchemas[name]);
        }
        continue;
      }
      queue.push(value);
    }
  }

  return resolved;
}

type ToolOutputSchema = NonNullable<Tool["outputSchema"]>;

let startRunOutputSchema: ToolOutputSchema | undefined;

/**
 * The self-contained wire schema of `start_run`. SDKs validate structured refusals too.
 * The successful run uses the REST component verbatim. Build once for the validator cache.
 */
export function getStartRunOutputSchema(): ToolOutputSchema {
  if (startRunOutputSchema) return startRunOutputSchema;
  const { componentSchemas } = getCatalog();
  const root = componentSchemas.StartRunResult;
  const schema = {
    type: "object",
    oneOf: [
      { $ref: "#/$defs/StartRunResult" },
      {
        type: "object",
        required: ["kind", "code", "error"],
        properties: {
          kind: { const: "tool_refusal" },
          code: { type: "string" },
          error: { type: "string" },
        },
      },
      {
        type: "object",
        required: ["kind", "status"],
        properties: { kind: { const: "route_refusal" }, status: { type: "integer" } },
        // A route problem carries its body. A successful launch missing its run id carries the original response.
        anyOf: [
          { required: ["body"] },
          { required: ["error", "launch"], properties: { error: { type: "string" } } },
        ],
      },
    ],
    $defs: { StartRunResult: root, ...collectReferencedSchemas(root, componentSchemas) },
  };
  startRunOutputSchema = JSON.parse(JSON.stringify(schema), (key, value: unknown) => {
    if (typeof value !== "string") return value;
    if (key === "description") return undefined;
    return key === "$ref" && value.startsWith(SCHEMA_REF_PREFIX)
      ? `#/$defs/${value.slice(SCHEMA_REF_PREFIX.length)}`
      : value;
  }) as ToolOutputSchema;
  return startRunOutputSchema;
}
