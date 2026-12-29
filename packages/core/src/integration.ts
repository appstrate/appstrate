// Copyright 2025-2026 Appstrate
// SPDX-License-Identifier: Apache-2.0

/**
 * AFPS Integration manifest — Zod schema, TypeScript types, and the
 * import-time scope/tool helpers Appstrate builds on top of the spec.
 *
 * Appstrate fully adopts AFPS (`docs`/`afps-spec/spec.md` §2, §3.5, §7)
 * as its integration manifest format. The base schemas are imported from
 * `@afps-spec/schema` (v2) and lightly extended here with the Appstrate
 * cross-field MUST rules that AFPS leaves to the consumer (scope-catalog
 * subset, per-tool auth-key disambiguation, connect.login output gating).
 *
 * Field vocabulary is snake_case (AFPS). The integration manifest
 * itself is read as AFPS canonical snake_case only — there is no camelCase
 * reading path on this schema. Reads and writes everywhere are AFPS
 * canonical.
 *
 * SCOPE NOTE — runtime vs manifest:
 *   The MANIFEST schema below is snake_case AFPS. The PURE RUNTIME
 *   types at the bottom of this file (`ConnectionOverrides`,
 *   `ResolvedConnection`, `ConnectionResolution*`, `AgentIntegrationScopeError`)
 *   describe the connection RESOLVER's output, not serialized manifest
 *   fields, so they keep idiomatic camelCase TS.
 */

import {
  integrationManifestSchema as afpsIntegrationManifestSchema,
  type IntegrationManifest as AfpsIntegrationManifest,
} from "@afps-spec/schema";
import {
  API_CALL_TOOL_NAME as SHARED_API_CALL_TOOL_NAME,
  API_UPLOAD_TOOL_NAME as SHARED_API_UPLOAD_TOOL_NAME,
  apiCallToolNameForAuth,
  apiUploadToolNameFor as deriveApiUploadToolName,
  assertUniqueApiToolAuthTokens,
} from "@appstrate/afps-shared/api-tool-naming";
import {
  credentialTemplateRefs,
  unsupportedTemplateExpressions,
} from "@appstrate/afps-shared/credential-template";
import {
  isHostUnboundedUriPattern,
  parseAuthorizedUriPattern,
  parseUrlFormPattern,
} from "@appstrate/afps-shared/authorized-uris";
import {
  HTTP_DELIVERY_PLACEMENTS,
  injectsHttpCredential,
  isBareAuthSchemePrefix,
  type AfpsHttpDelivery,
  type HttpDeliveryPlacement,
} from "@appstrate/afps-shared/delivery-http";
import { normaliseMcpToolBody, normaliseMcpToolNamespace } from "@appstrate/afps-shared/mcp-naming";
import { parseScopedName } from "./naming.ts";
import { isPlainObject } from "./safe-json.ts";
import { JsonPathSyntaxError, parseJsonPath } from "@appstrate/afps-shared/jsonpath";
import { isVariableTemplate, variableRefs } from "@appstrate/afps-shared/connection-variables";
import { loginBlockIssues, type LoginBlockView } from "@appstrate/afps-shared/runtime-expression";
import { z } from "zod";
import { SCOPE_TOKEN_RE } from "./www-authenticate.ts";
import { isToolsWildcard, TOOLS_WILDCARD, type ManifestIntegrationEntry } from "./dependencies.ts";
import {
  getMcpServerWorkspaceMount,
  workspaceMountCollision,
  MCP_SERVER_APPSTRATE_META_KEY,
  MCP_SERVER_RUNTIME_CAPABILITIES,
  MCP_SERVER_RUNTIMES,
  MCP_SERVER_WORKSPACE_META_KEY,
  isMcpServerRuntime,
} from "./mcp-server.ts";

/** RFC 3986 `scheme://` prefix of an authority-form templated authorized_uris entry. */
const TEMPLATE_SCHEME_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

// ─────────────────────────────────────────────
// Appstrate vendor extension: api_call (`_meta["dev.appstrate/api"]`)
// ─────────────────────────────────────────────

/**
 * `_meta` key carrying the Appstrate-specific `api_call` capability. This is a
 * vendor extension (AFPS §10) — orthogonal to `source.kind`. Any integration
 * (`local`, `remote`, or `none`) MAY expose the credential-injecting HTTP proxy
 * by declaring one or more auths under `_meta["dev.appstrate/api"].auths`.
 *
 * Shape: `{ auths: { <authKey>: { upload_protocols?: string[] } } }`. Presence
 * of an `authKey` opts that auth into the `api_call` tool. Single opted-in auth
 * → the tool is named `api_call`; multiple → `api_call__{authToken}` per auth
 * (the raw key when short, otherwise a stable bounded alias).
 */
export const API_META_KEY = "dev.appstrate/api";

export const OAUTH_META_KEY = "dev.appstrate/oauth";
export const AUTH_META_KEY = "dev.appstrate/auth";
export const CONNECT_META_KEY = "dev.appstrate/connect";
/** Integration-level `_meta` key `{ requirement }`: see {@link connectionRequirement}. */
export const CONNECTION_META_KEY = "dev.appstrate/connection";
/**
 * What an integration asks of a connection, `_meta["dev.appstrate/connection"].requirement`:
 * `required`, it cannot serve a run without one; `optional`, a remote server called without a
 * credential when nothing is in reach. Absent: neither (a connection when the agent selects tools).
 */
export const CONNECTION_REQUIREMENTS = ["required", "optional"] as const;
export type ConnectionRequirement = (typeof CONNECTION_REQUIREMENTS)[number];
/** Integration-level `_meta` key `{ integration }`: see {@link replacedByIntegration}. */
const REPLACED_BY_META_KEY = "dev.appstrate/replaced-by";
const replacedByMetaSchema = z.strictObject({
  integration: z
    .string()
    .refine((id) => parseScopedName(id) !== null, "must be a package id, such as @scope/name"),
});
const authMetaSchema = z.object({ required: z.boolean().optional() });
const connectionMetaSchema = z.strictObject({
  requirement: z.enum(CONNECTION_REQUIREMENTS).optional(),
});
const oauthMetaSchema = z.object({
  scope_separator: z.string().optional(),
  refresh_token_issuance: z.string().optional(),
  /**
   * Authorize-URL query params sent only when the flow creates a connection, never on a
   * reconnect: e.g. `{ "prompt": "select_account" }` for a provider that then asks which account.
   * Opt-in per provider: some authorization servers refuse a `prompt` they do not know.
   */
  new_connection_params: z.record(z.string(), z.string()).optional(),
});
const connectMetaSchema = z.object({
  tool: z.string().optional(),
  run_at: z.enum(["link", "run-start"]).optional(),
  reauth_on: z.array(z.int()).optional(),
  produces: z.array(z.string()).optional(),
  persist_login_secret: z.boolean().optional(),
});

function metaValue(owner: unknown, key: string): unknown {
  return isPlainObject(owner) && isPlainObject(owner._meta) ? owner._meta[key] : undefined;
}

export function appstrateAuthRequired(auth: unknown): boolean {
  return authMetaSchema.safeParse(metaValue(auth, AUTH_META_KEY)).data?.required === true;
}

export function getAppstrateOAuthMeta(auth: unknown) {
  return oauthMetaSchema.safeParse(metaValue(auth, OAUTH_META_KEY)).data;
}

export function getAppstrateConnectMeta(connect: unknown) {
  return connectMetaSchema.safeParse(metaValue(connect, CONNECT_META_KEY)).data;
}

/**
 * The MCP tool an auth's `connect.tool` login runs, named by
 * `connect._meta["dev.appstrate/connect"].tool` or else by `connect.tool.name`; `undefined` when
 * the auth declares no `connect.tool` or names no tool.
 */
export function connectToolName(auth: { connect?: unknown }): string | undefined {
  const connect = auth.connect;
  if (!isPlainObject(connect) || connect.tool === undefined) return undefined;
  const name =
    getAppstrateConnectMeta(connect)?.tool ||
    (isPlainObject(connect.tool) ? connect.tool.name : undefined);
  return typeof name === "string" && name !== "" ? name : undefined;
}

/**
 * WRITE-path rule of {@link CONNECT_META_KEY}: the keys of its schema, with their types, and
 * nothing else. A reader drops what it does not know, so a misspelt `produces` would leave the
 * login tool's outputs unchecked.
 */
export function findInvalidConnectMeta(manifest: unknown): AuthManifestIssue[] {
  const auths = isPlainObject(manifest) ? manifest.auths : undefined;
  const found: AuthManifestIssue[] = [];
  for (const [authKey, auth] of Object.entries(isPlainObject(auths) ? auths : {})) {
    const value = metaValue(isPlainObject(auth) ? auth.connect : undefined, CONNECT_META_KEY);
    if (value === undefined) continue;
    for (const issue of connectMetaSchema.strict().safeParse(value).error?.issues ?? []) {
      found.push({
        authKey,
        path: ["auths", authKey, "connect", "_meta", CONNECT_META_KEY, ...issue.path.map(String)],
        message:
          issue.code === "unrecognized_keys"
            ? `${issue.message}; the keys are ${Object.keys(connectMetaSchema.shape).join(", ")}`
            : issue.message,
      });
    }
  }
  return found;
}

const APPSTRATE_META_NAMESPACE = API_META_KEY.slice(0, API_META_KEY.indexOf("/") + 1);

// ─────────────────────────────────────────────
// Appstrate vendor extension: runtime binding (`_meta["dev.appstrate/platform"]`)
// ─────────────────────────────────────────────

/**
 * `_meta` key binding an integration to the runtime that executes the run: its MCP endpoint is the
 * runtime's own, and the runtime authenticates to it. The declared `source.remote.url` is never
 * contacted by a runtime that honours the key; a runtime that does not know the key leaves the
 * integration unbound.
 *
 * Shape: `{}`. The declaration is a JSON object under the key (AFPS §10.1); any other value binds
 * nothing. Legal only on an unauthenticated (`auths` absent) `source.kind: "remote"` integration
 * (`integrationManifestSchema`). Only a system package may carry it: every org write path refuses
 * it (`findRuntimeBinding`), because a bound integration receives the platform's own run tools,
 * called as the run.
 */
export const PLATFORM_META_KEY = "dev.appstrate/platform";

/**
 * Id of the system integration that ships the run tools and carries {@link PLATFORM_META_KEY}
 * (its catalog: the manifest of the `@appstrate/platform` system package). An agent
 * declares it to receive those tools; the manifests the platform writes on an author's behalf
 * (inline-run defaults, the default agent) name it.
 * Whether an integration is bound to the runtime is never read from this id:
 * {@link isRuntimeBoundIntegration} decides.
 */
export const PLATFORM_INTEGRATION_ID = "@appstrate/platform";

/** The exposed name of `tool` of {@link PLATFORM_INTEGRATION_ID}, as the agent sees it. */
export function platformToolName(tool: string): string {
  return `${normaliseMcpToolNamespace(PLATFORM_INTEGRATION_ID)}__${tool}`;
}

/**
 * The platform's own name of a tool, whichever of the two a transcript records: the exposed one
 * ({@link platformToolName}) or its own. Another integration's tool keeps its whole name.
 */
export function platformOwnName(toolName: string): string {
  const prefix = platformToolName("");
  return toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName;
}

/**
 * The tools of {@link PLATFORM_INTEGRATION_ID} that act in Appstrate with the rights of the person
 * a run serves, in the order the agent editor lists them. A selection holds one only by its name:
 * neither the default selection nor {@link TOOLS_WILDCARD} does.
 */
export const APPSTRATE_TOOL_NAMES = [
  "get_me",
  "search",
  "describe",
  "invoke_operation",
  "list_files",
  "read",
  "validate_package_file",
  "import_package_file",
] as const;
export type AppstrateToolName = (typeof APPSTRATE_TOOL_NAMES)[number];

export function isAppstrateToolName(name: string): name is AppstrateToolName {
  return (APPSTRATE_TOOL_NAMES as readonly string[]).includes(name);
}

/**
 * The integration tool a run's tool call reached, as stamped by the host on the descriptor it
 * exposes (`_meta["dev.appstrate/integration"]`).
 */
export interface ToolIntegration {
  /** Integration package id (`@scope/name`). */
  id: string;
  /** The tool's name on its server. */
  tool: string;
  /** The server's `title`, else `annotations.title`. */
  title?: string;
}

/** How an integration's tools are reached: `source.kind` of its manifest (AFPS default `none`). */
export const INTEGRATION_SOURCE_KINDS = ["remote", "local", "none"] as const;
export type IntegrationSourceKind = (typeof INTEGRATION_SOURCE_KINDS)[number];

/** The range under which the platform declares {@link PLATFORM_INTEGRATION_ID} on an author's behalf. */
export const PLATFORM_INTEGRATION_RANGE = "^1.0.0";

/**
 * Whether an agent's integration entries reach the platform's `log` tool, the only way an agent
 * writes its own progress entries (its messages and tool calls are journaled regardless). No
 * `tools` selection inherits `default_tools`, which list it.
 */
export function selectsPlatformLog(
  entries: readonly Pick<ManifestIntegrationEntry, "id" | "tools">[],
): boolean {
  const entry = entries.find((candidate) => candidate.id === PLATFORM_INTEGRATION_ID);
  if (!entry) return false;
  return entry.tools === undefined || isToolsWildcard(entry.tools) || entry.tools.includes("log");
}

/**
 * Is this integration bound to the runtime ({@link PLATFORM_META_KEY})? THE predicate: the spawn
 * resolver, activation, the manifest schema, the write rule and the CLI read it, never the
 * package id. The value
 * must be a JSON object (AFPS §10.1), so `null` or a scalar binds nothing.
 */
export function isRuntimeBoundIntegration(manifest: unknown): boolean {
  if (!isPlainObject(manifest)) return false;
  const meta = manifest._meta;
  return isPlainObject(meta) && isPlainObject(meta[PLATFORM_META_KEY]);
}

/**
 * `_meta` key a local integration's runner reads for what it takes from the run itself. Shape:
 * `{ sized?: boolean; network?: "proxy" }`. `sized: true` asks for the run's size (`run_size`);
 * `network: "proxy"` asks for outbound access through the sidecar's forward proxy. Only a system
 * package may declare either ({@link findRuntimeBinding}).
 */
export const RUNNER_META_KEY = "dev.appstrate/runner";

/** The runner declaration under {@link RUNNER_META_KEY}, or `undefined` when there is none. */
function runnerMeta(manifest: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(manifest) || !isPlainObject(manifest._meta)) return undefined;
  const runner = manifest._meta[RUNNER_META_KEY];
  return isPlainObject(runner) ? runner : undefined;
}

/** Does this integration's runner ask for the run's size (`_meta["dev.appstrate/runner"].sized`)? */
export function declaresSizedRunner(manifest: unknown): boolean {
  return runnerMeta(manifest)?.sized === true;
}

/**
 * Does this integration's runner ask for outbound access through the sidecar's forward proxy
 * (`_meta["dev.appstrate/runner"].network: "proxy"`)? Any other value asks for nothing.
 */
export function requestsProxyNetwork(manifest: unknown): boolean {
  return runnerMeta(manifest)?.network === "proxy";
}

/**
 * Does this integration give the run its workspace: it mounts the workspace
 * (`_meta["dev.appstrate/workspace"]`, parsed by {@link getMcpServerWorkspaceMount}) AND its runner
 * is the run's machine (`_meta["dev.appstrate/runner"].sized`)? A runner that only mounts the
 * workspace to act on it (a git client) does not give the agent one. THE predicate for "this
 * integration is the run's sandbox": callers ask it, never the package id.
 */
export function providesWorkspace(manifest: unknown): boolean {
  if (!declaresSizedRunner(manifest)) return false;
  try {
    // The mount the sidecar gives the runner: a malformed one is no workspace.
    return getMcpServerWorkspaceMount(manifest as unknown as IntegrationManifest) !== undefined;
  } catch {
    return false;
  }
}

/**
 * Is this integration part of the run itself: bound to the runtime ({@link isRuntimeBoundIntegration})
 * or giving the run its workspace ({@link providesWorkspace})? The platform activates such a SYSTEM
 * integration in every space without a row and counts its tool definitions as approved by the
 * release.
 */
export function isPartOfRun(manifest: unknown): boolean {
  return isRuntimeBoundIntegration(manifest) || providesWorkspace(manifest);
}

/**
 * WRITE-path refusal of what only a package the platform ships may declare: {@link PLATFORM_META_KEY}
 * (the run's own tools) and a runner's `network` and `sized` requests under {@link RUNNER_META_KEY}
 * (outbound access through the sidecar's forward proxy, the run's size). The caller applies it to
 * every non-system manifest it stores.
 */
export function findRuntimeBinding(manifest: unknown): { path: IssuePath; message: string }[] {
  const issues: { path: IssuePath; message: string }[] = [];
  if (isRuntimeBoundIntegration(manifest)) {
    issues.push({
      path: ["_meta", PLATFORM_META_KEY],
      message: `_meta["${PLATFORM_META_KEY}"] is reserved for system packages`,
    });
  }
  const runner = runnerMeta(manifest);
  for (const key of ["network", "sized"] as const) {
    if (runner?.[key] === undefined) continue;
    issues.push({
      path: ["_meta", RUNNER_META_KEY, key],
      message: `_meta["${RUNNER_META_KEY}"].${key} is reserved for system packages`,
    });
  }
  return issues;
}

/**
 * WRITE-path refusal of a workspace mount (`_meta["dev.appstrate/workspace"].mount`) that overlaps
 * a path the sidecar writes into the runner or a system path ({@link workspaceMountCollision}),
 * the manifest's own `delivery.files` paths included. A malformed declaration is the schema's to
 * report. The sidecar refuses to start such a runner, for a manifest stored before this rule.
 */
export function findWorkspaceMountCollisions(
  manifest: unknown,
): { path: IssuePath; message: string }[] {
  let mount;
  try {
    mount = getMcpServerWorkspaceMount(manifest as unknown as IntegrationManifest);
  } catch {
    return [];
  }
  if (mount === undefined) return [];
  const auths = (manifest as { auths?: unknown }).auths;
  const files = Object.values(isPlainObject(auths) ? auths : {}).flatMap((auth) => {
    const delivery = isPlainObject(auth) ? auth.delivery : undefined;
    const declared = isPlainObject(delivery) ? delivery.files : undefined;
    return isPlainObject(declared) ? Object.keys(declared) : [];
  });
  const collision = workspaceMountCollision(mount.mount, files);
  if (collision === null) return [];
  return [
    {
      path: ["_meta", MCP_SERVER_WORKSPACE_META_KEY, "mount"],
      message:
        `workspace mount "${mount.mount}" overlaps "${collision}": a workspace mount may not ` +
        `equal, contain or sit under a path the sidecar writes into the runner (its code, the run ` +
        `CA, a delivery.files credential) or a system path`,
    },
  ];
}

/**
 * Resumable-upload protocols an api_call auth MAY advertise under
 * `_meta["dev.appstrate/api"].auths.{key}.upload_protocols`. This is an open
 * string array of *reserved* values: producers MAY emit other
 * (reverse-DNS-qualified) values and consumers MUST tolerate them. The
 * upload adapters of `@appstrate/afps-runtime/resolvers/upload` use this list to recognise the well-known
 * protocols; non-reserved values flow through as opaque strings.
 */
export const RESERVED_INTEGRATION_UPLOAD_PROTOCOLS = [
  "google-resumable",
  "s3-multipart",
  "tus",
  "ms-resumable",
] as const;

// ─────────────────────────────────────────────
// Integration manifest (AFPS + Appstrate cross-field rules)
// ─────────────────────────────────────────────

/**
 * True for an `oauth2` auth declaring `connect.login` (AFPS §7.7, *On an `oauth2` auth method*):
 * its first token is acquired by a token request to `token_endpoint` carrying the grant the user
 * submits through `credentials.schema`, instead of the authorization-code flow. Once acquired, the
 * connection is an ordinary oauth2 one.
 */
export function acquiresByConnectLogin(auth: { type?: unknown; connect?: unknown }): boolean {
  return (
    auth.type === "oauth2" && (auth.connect as { login?: unknown } | undefined)?.login !== undefined
  );
}

/**
 * The integration manifest validator. The base structural schema comes from
 * `@afps-spec/schema` (snake_case, `source` discriminant, RFC 8414 OAuth,
 * `_meta` extensions). The AFPS schema already enforces its own MUST rules
 * (≥1 auth, oauth2 discovery-or-endpoints, credentials.schema for
 * api_key/basic/custom, exactly-one connect login|tool, ≥1 delivery channel,
 * http exclusive of env/files).
 *
 * Appstrate layers four additional cross-field rules AFPS leaves to the
 * consumer:
 *   1. `authorized_uris` MUST be non-empty unless `allow_all_uris` is set.
 *   2. `required_scopes` ⊆ `scope_catalog` (when both declared).
 *   3. `scope_catalog[].implies` targets MUST exist in the catalog; no
 *      self-imply.
 *   4. `tools_policy.{name}.required_scopes` is a per-auth map
 *      `{ <auth_key>: string[] }`: every key MUST be a declared `auths` entry
 *      and its scopes MUST be ⊆ that auth's `scope_catalog`. Keying by auth
 *      binds scopes to an auth for consent inference only — NOT an exclusivity
 *      lock (any connected auth may serve the tool at runtime; see
 *      {@link connectableAuthKeysForAgent}).
 */
/**
 * Walk an arbitrary JSON-Schema-like object tree and emit the path of every
 * `$ref` whose string value does NOT start with `#`. Used by the §7.5 / §8.7
 * SSRF guard to forbid non-fragment `$ref` inside `credentials.schema` —
 * external `$ref` would otherwise let a malicious manifest steer the validator
 * into a network fetch at import time.
 */
function walkForNonFragmentRefs(
  node: unknown,
  path: (string | number)[],
  emit: (path: (string | number)[]) => void,
): void {
  if (Array.isArray(node)) {
    node.forEach((item, i) => walkForNonFragmentRefs(item, [...path, i], emit));
    return;
  }
  if (node && typeof node === "object") {
    const obj = node as Record<string, unknown>;
    if (typeof obj.$ref === "string" && !obj.$ref.startsWith("#")) {
      emit([...path, "$ref"]);
    }
    for (const [k, v] of Object.entries(obj)) {
      if (k === "$ref") continue;
      walkForNonFragmentRefs(v, [...path, k], emit);
    }
  }
}

/** Spelling of a key that lands in a connection's `identity_claims` bag. */
const IDENTITY_CLAIM_KEY = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

/** One identity claim key that is not snake_case, located in the manifest. */
export interface IdentityClaimKeyViolation {
  key: string;
  /** Manifest path of the key, e.g. `["auths", "oauth", "identity_claims", "accountId"]`. */
  path: (string | number)[];
  message: string;
}

/**
 * List the `auths.<k>.identity_claims` keys and `connect.login.identity_outputs`
 * names that are not snake_case (`extractIdentity` reads `account_id` only).
 * A WRITE-path policy, not part of {@link integrationManifestSchema}: that schema
 * also parses immutable published manifests, which must stay readable.
 */
export function findNonSnakeCaseIdentityClaimKeys(manifest: unknown): IdentityClaimKeyViolation[] {
  if (typeof manifest !== "object" || manifest === null) return [];
  const auths = (manifest as { auths?: unknown }).auths;
  if (typeof auths !== "object" || auths === null) return [];
  const found: IdentityClaimKeyViolation[] = [];
  const check = (key: unknown, path: (string | number)[]) => {
    if (typeof key !== "string" || IDENTITY_CLAIM_KEY.test(key)) return;
    found.push({
      key,
      path,
      message: `identity claim key '${key}' must be snake_case (e.g. account_id)`,
    });
  };
  for (const [authKey, auth] of Object.entries(auths)) {
    const { identity_claims, connect } = (auth ?? {}) as {
      identity_claims?: unknown;
      connect?: { login?: { identity_outputs?: unknown } };
    };
    if (typeof identity_claims === "object" && identity_claims !== null) {
      for (const claim of Object.keys(identity_claims)) {
        check(claim, ["auths", authKey, "identity_claims", claim]);
      }
    }
    const outputs = connect?.login?.identity_outputs;
    if (Array.isArray(outputs)) {
      outputs.forEach((name, index) => {
        check(name, ["auths", authKey, "connect", "login", "identity_outputs", index]);
      });
    }
  }
  return found;
}

type IssuePath = (string | number)[];

/** One write-path refusal of an auth, located in the manifest. */
export interface AuthManifestIssue {
  authKey: string;
  path: IssuePath;
  message: string;
}

export { SCOPE_TOKEN_RE };
/** One OAuth scope token (RFC 6749 §3.3). */
export const scopeTokenSchema = z
  .string()
  .regex(SCOPE_TOKEN_RE, "must be one OAuth scope token (RFC 6749 §3.3)");

/** The scopes of a manifest that are not one {@link scopeTokenSchema} token: a WRITE-path policy. */
export function findInvalidScopeTokens(manifest: unknown): AuthManifestIssue[] {
  if (typeof manifest !== "object" || manifest === null) return [];
  const { auths, tools_policy } = manifest as { auths?: unknown; tools_policy?: unknown };
  const found: AuthManifestIssue[] = [];
  const check = (authKey: string, scopes: unknown, path: IssuePath, leaf: string[] = []) => {
    if (!Array.isArray(scopes)) return;
    scopes.forEach((scope, index) => {
      if (scopeTokenSchema.safeParse(scope).success) return;
      found.push({
        authKey,
        path: [...path, index, ...leaf],
        message: `scope ${JSON.stringify(scope)} is not one OAuth scope token (RFC 6749 §3.3): no space, quote or backslash`,
      });
    });
  };
  for (const [authKey, auth] of Object.entries(auths ?? {})) {
    const a = (auth ?? {}) as { required_scopes?: unknown; scope_catalog?: unknown };
    check(authKey, a.required_scopes, ["auths", authKey, "required_scopes"]);
    const catalog = Array.isArray(a.scope_catalog) ? a.scope_catalog : [];
    check(
      authKey,
      catalog.map((entry: { value?: unknown } | null) => entry?.value),
      ["auths", authKey, "scope_catalog"],
      ["value"],
    );
  }
  for (const [tool, policy] of Object.entries(tools_policy ?? {})) {
    const required = (policy as { required_scopes?: unknown } | null)?.required_scopes;
    for (const [authKey, scopes] of Object.entries(required ?? {})) {
      check(authKey, scopes, ["tools_policy", tool, "required_scopes", authKey]);
    }
  }
  return found;
}

/**
 * List the auths that inject a credential over HTTP without an `authorized_uris` allowlist that
 * names their hosts — the write-path twin of the run-time `credentialUrlPolicy`.
 */
export function findUnboundedInjectedCredentials(manifest: unknown): AuthManifestIssue[] {
  if (typeof manifest !== "object" || manifest === null) return [];
  const auths = (manifest as { auths?: unknown }).auths;
  if (typeof auths !== "object" || auths === null) return [];
  const found: AuthManifestIssue[] = [];
  for (const [authKey, auth] of Object.entries(auths)) {
    const a = (auth ?? {}) as {
      type?: unknown;
      allow_all_uris?: unknown;
      authorized_uris?: unknown;
      delivery?: { http?: AfpsHttpDelivery };
    };
    if (!injectsHttpCredential(typeof a.type === "string" ? a.type : "", a.delivery?.http)) {
      continue;
    }
    const uris: unknown[] = Array.isArray(a.authorized_uris) ? a.authorized_uris : [];
    if (a.allow_all_uris === true) {
      found.push({
        authKey,
        path: ["auths", authKey, "allow_all_uris"],
        message: `auth '${authKey}' injects a credential, so it cannot set allow_all_uris; list its hosts in authorized_uris`,
      });
    } else if (uris.length === 0) {
      found.push({
        authKey,
        path: ["auths", authKey, "authorized_uris"],
        message: `auth '${authKey}' injects a credential, so it must list its hosts in authorized_uris`,
      });
    }
    uris.forEach((pattern, index) => {
      if (typeof pattern !== "string" || !isHostUnboundedUriPattern(pattern)) return;
      found.push({
        authKey,
        path: ["auths", authKey, "authorized_uris", index],
        message: `authorized_uris entry "${pattern}" of auth '${authKey}', which injects a credential, does not bound the host; name it (https://api.example.com/**), keep a wildcard under a registrable domain (https://*.example.com/**, not https://*.github.io/**), or render the host from the connection (https://{$credential.<field>}/**, "{$credential.<field>}/**")`,
      });
    });
  }
  return found;
}

/**
 * List the `http://` entries of the auths that inject a credential over HTTP: the caller picks
 * which entry a call matches, so a cleartext one lets it send the credential unencrypted.
 * `isTrustedHost` exempts a host the operator designated as internal, where plain HTTP is the
 * deployment's own choice. Write-path only: a published manifest still loads.
 */
export function findCleartextInjectedCredentials(
  manifest: unknown,
  isTrustedHost: (host: string) => boolean = () => false,
): AuthManifestIssue[] {
  if (typeof manifest !== "object" || manifest === null) return [];
  const auths = (manifest as { auths?: unknown }).auths;
  if (typeof auths !== "object" || auths === null) return [];
  const found: AuthManifestIssue[] = [];
  for (const [authKey, auth] of Object.entries(auths)) {
    const a = (auth ?? {}) as {
      type?: unknown;
      authorized_uris?: unknown;
      delivery?: { http?: AfpsHttpDelivery };
    };
    if (!injectsHttpCredential(typeof a.type === "string" ? a.type : "", a.delivery?.http)) {
      continue;
    }
    const uris: unknown[] = Array.isArray(a.authorized_uris) ? a.authorized_uris : [];
    uris.forEach((pattern, index) => {
      if (typeof pattern !== "string") return;
      const entry = parseAuthorizedUriPattern(pattern);
      if (entry.kind !== "url" || entry.scheme !== "http://" || isTrustedHost(entry.host)) return;
      found.push({
        authKey,
        path: ["auths", authKey, "authorized_uris", index],
        message: `authorized_uris entry "${pattern}" of auth '${authKey}', which injects a credential, is plain http; use https://`,
      });
    });
  }
  return found;
}

type AuthMethod = NonNullable<AfpsIntegrationManifest["auths"]>[string];

/** The {@link HTTP_DELIVERY_PLACEMENTS} each auth type may declare. */
export const AUTH_TYPE_HTTP_PLACEMENTS: Readonly<
  Record<AuthMethod["type"], readonly HttpDeliveryPlacement[]>
> = {
  api_key: HTTP_DELIVERY_PLACEMENTS,
  custom: HTTP_DELIVERY_PLACEMENTS,
  oauth2: ["header"],
  basic: ["header"],
  mtls: [],
};

/** What a `delivery.http.in` that is no {@link HTTP_DELIVERY_PLACEMENTS} should be instead. */
export const UNKNOWN_HTTP_PLACEMENT =
  'must be "header" or, on an api_key or custom auth, "query". A key the API wants in the URL ' +
  "path or in the body is declared under delivery.env, and the call places it: write " +
  "{{field}} in the api_call target or body.";

/**
 * Why `authType` may not deliver over `http` where it says, and what to write instead. Takes an
 * unvalidated manifest's block too: a runner of a local bundle reads one.
 */
export function httpPlacementRefusal(
  authType: string,
  http: { in?: string; name?: string; prefix?: string },
): string | null {
  const placement = http.in ?? "header";
  if (placement === "cookie") {
    const prefix = JSON.stringify(`${http.name ?? "<cookie name>"}=${http.prefix ?? ""}`);
    return `delivery.http.in "cookie" is not accepted: a cookie is a request header. Write in: "header", name: "Cookie", prefix: ${prefix}.`;
  }
  if (!HTTP_DELIVERY_PLACEMENTS.some((known) => known === placement)) {
    return `delivery.http.in ${UNKNOWN_HTTP_PLACEMENT}`;
  }
  const accepted: readonly string[] = AUTH_TYPE_HTTP_PLACEMENTS[authType as AuthMethod["type"]] ?? [
    "header",
  ];
  if (accepted.includes(placement)) return null;
  const refused = `delivery.http.in "${placement}" is not accepted on an auth of type ${authType}`;
  switch (authType) {
    case "oauth2":
      return `${refused}: an access token must not travel in a URL (RFC 9700 §4.3.2). Write in: "header", name: "Authorization", prefix: "Bearer ".`;
    case "basic":
      return `${refused}: HTTP Basic is a header scheme (RFC 7617). Write in: "header", name: "Authorization", prefix: "Basic ", encoding: "base64". A key the API reads from a query parameter is an api_key or custom auth.`;
    default:
      return `${refused}.`;
  }
}

export const integrationManifestSchema = afpsIntegrationManifestSchema.superRefine((m, ctx) => {
  const manifest = m as unknown as IntegrationManifest;
  const auths = manifest.auths ?? {};

  // (0) A `local` integration's Appstrate `_meta` hints: the workspace mount and the runtime
  // override must be well-formed and compatible with `source.server.type`.
  const localServer = getLocalServer(manifest);
  if (localServer !== null) {
    try {
      getMcpServerWorkspaceMount(manifest);
    } catch (err) {
      ctx.addIssue({
        code: "custom",
        path: ["_meta", MCP_SERVER_WORKSPACE_META_KEY],
        message: err instanceof Error ? err.message : String(err),
      });
    }
    const meta = (manifest as { _meta?: Record<string, unknown> })._meta;
    const hint = meta?.[MCP_SERVER_APPSTRATE_META_KEY] as { runtime?: unknown } | undefined;
    if (hint?.runtime !== undefined) {
      if (!isMcpServerRuntime(hint.runtime)) {
        ctx.addIssue({
          code: "custom",
          path: ["_meta", MCP_SERVER_APPSTRATE_META_KEY, "runtime"],
          message:
            `Unsupported MCP server runtime ${JSON.stringify(hint.runtime)}. ` +
            `Expected one of: ${MCP_SERVER_RUNTIMES.join(", ")}.`,
        });
      } else {
        const compatibleType = MCP_SERVER_RUNTIME_CAPABILITIES[hint.runtime].manifestServerType;
        if (localServer.type !== compatibleType) {
          ctx.addIssue({
            code: "custom",
            path: ["_meta", MCP_SERVER_APPSTRATE_META_KEY, "runtime"],
            message: `Runtime '${hint.runtime}' requires source.server.type '${compatibleType}'.`,
          });
        }
      }
    }
  }

  for (const [authKey, auth] of Object.entries(auths)) {
    for (const [owner, key, schema, path] of [
      [auth, AUTH_META_KEY, authMetaSchema, []],
      [auth, OAUTH_META_KEY, oauthMetaSchema, []],
      [auth.connect, CONNECT_META_KEY, connectMetaSchema, ["connect"]],
    ] as const) {
      const value = metaValue(owner, key);
      if (value === undefined) continue;
      const parsed = schema.safeParse(value);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          ctx.addIssue({
            code: "custom",
            path: ["auths", authKey, ...path, "_meta", key, ...issue.path],
            message: issue.message,
          });
        }
      }
    }
    // (1) authorized_uris non-empty unless allow_all_uris.
    const authorizedUris = auth.authorized_uris ?? [];
    if (authorizedUris.length === 0 && auth.allow_all_uris !== true) {
      ctx.addIssue({
        code: "custom",
        message:
          "auths.{key}.authorized_uris must declare at least one URI pattern (or set allow_all_uris)",
        path: ["auths", authKey, "authorized_uris"],
      });
    }

    // (1b) §7.5 / §8.7 SSRF guard — credentials.schema $ref MUST be a local
    // fragment-only pointer. External `$ref` would let a malicious manifest
    // trigger validator-side fetches at install/validation time.
    const credentialsSchema = (auth as { credentials?: { schema?: unknown } }).credentials?.schema;
    if (credentialsSchema && typeof credentialsSchema === "object") {
      walkForNonFragmentRefs(credentialsSchema, [], (detectedPath) => {
        ctx.addIssue({
          code: "custom",
          message:
            "Non-fragment $ref in credentials.schema is forbidden (AFPS §7.5 / §8.7 SSRF guard)",
          path: ["auths", authKey, "credentials", "schema", ...detectedPath],
        });
      });
    }

    // (1c) §7.6 install gate — a placement the auth type cannot use is refused here, where its
    // author can act on it. On `mtls` the whole `delivery.http` block is refused by (1e).
    const httpDelivery = auth.delivery.http;
    const refusedPlacement =
      httpDelivery && auth.type !== "mtls" ? httpPlacementRefusal(auth.type, httpDelivery) : null;
    if (refusedPlacement !== null) {
      ctx.addIssue({
        code: "custom",
        message: refusedPlacement,
        path: ["auths", authKey, "delivery", "http", "in"],
      });
    }

    // (1d) §7.6 install gate — `prefix` is a LITERAL prepended to the rendered
    // value, so an auth-scheme prefix must carry its own separator ("Bearer ",
    // not "Bearer"). A bare scheme renders `Authorization: BearerTOKEN`, which
    // every upstream rejects as a malformed credential. The injector
    // (`planHttpDeliveryInjection`) concatenates verbatim and repairs nothing,
    // so the defect is caught here — where the manifest author can act on it —
    // instead of at request time inside a run. The grammar itself lives in
    // `@appstrate/afps-shared`: the portable runtime gates a hand-authored
    // creds file the same way, and one rule may not have two spellings. An auth
    // scheme exists in a header only: a query parameter's prefix is any literal.
    const httpPrefix = httpDelivery?.in === "header" ? httpDelivery.prefix : undefined;
    if (httpPrefix !== undefined && isBareAuthSchemePrefix(httpDelivery?.name ?? "", httpPrefix)) {
      ctx.addIssue({
        code: "custom",
        message: `delivery.http.prefix "${httpPrefix}" is a bare auth scheme — prefix is a literal (AFPS §7.6) and is concatenated verbatim, so it must include its own separator. Write "${httpPrefix} ".`,
        path: ["auths", authKey, "delivery", "http", "prefix"],
      });
    }

    // (1e) §7.2 + §7.6 install gate — `mtls` + `delivery.http` cannot be
    // honoured: the MITM proxy terminates upstream TLS and re-fetches, so
    // there is no first-class way to drive a client-cert handshake on the
    // upstream leg. Reject at import time; the integration author should
    // use `delivery.files` to deliver the cert + key to the spawned runner
    // and let the runner's own HTTP client perform the mtls handshake.
    if (auth.type === "mtls") {
      const mtlsHttp = (auth as { delivery?: { http?: unknown } }).delivery?.http;
      if (mtlsHttp !== undefined) {
        ctx.addIssue({
          code: "custom",
          message:
            "mtls + delivery.http is not supported — the MITM proxy cannot perform mtls on the upstream handshake. Use delivery.files instead.",
          path: ["auths", authKey, "delivery", "http"],
        });
      }
    }

    // (1f) §7.4 install gate — an `identity_claims` JSONPath is parsed here, so an unsupported
    // form fails the import instead of the first connect. The `connect.login` ones are
    // `loginBlockIssues`' (write paths and connect start).
    const checkJsonPath = (path: string, at: (string | number)[]) => {
      try {
        parseJsonPath(path);
      } catch (err) {
        if (!(err instanceof JsonPathSyntaxError)) throw err;
        ctx.addIssue({
          code: "custom",
          message: `${err.message} — supported: $, .name, ['name'], [0], [-1]`,
          path: ["auths", authKey, ...at],
        });
      }
    };
    const identityClaims = (auth as { identity_claims?: Record<string, string> }).identity_claims;
    for (const [claim, path] of Object.entries(identityClaims ?? {})) {
      checkJsonPath(path, ["identity_claims", claim]);
    }

    // (1g) Entries templated with `{$credential.<field>}` reference declared, required
    // fields, in the authority of a `scheme://` entry or as a leading whole URL. Forbidden
    // with `connect` (its hosts are pinned past the SSRF gate) and on oauth2 (a refresh keeps only
    // tokens in the bundle). Allowed on api_call: its consumers pin only the declared literal
    // entries. Entries carrying `{$variable.<name>}` are `@afps-spec/schema`'s (§7.9, §7.12).
    const credentialFields = credentialsSchema as
      { properties?: Record<string, unknown>; required?: unknown } | undefined;
    const declaredFields = new Set(Object.keys(credentialFields?.properties ?? {}));
    const requiredFields = credentialFields?.required;
    authorizedUris.forEach((pattern, index) => {
      const refs = credentialTemplateRefs(pattern);
      if (refs.length === 0) return;
      const path = ["auths", authKey, "authorized_uris", index];
      // Outside the URL form, placeholders live in the authority only: a rendered `..` in a path
      // would widen it.
      const scheme = TEMPLATE_SCHEME_PREFIX.exec(pattern);
      const afterScheme = scheme ? pattern.slice(scheme[0].length) : "";
      const authorityEnd = afterScheme.search(/[/?#]/);
      if (!scheme) {
        if (!parseUrlFormPattern(pattern)) {
          ctx.addIssue({
            code: "custom",
            message: `authorized_uris entry "${pattern}" is templated without a scheme:// prefix; without one, the entry must be a single leading placeholder followed by nothing or a "/" path without placeholders`,
            path,
          });
        }
      } else if (
        authorityEnd !== -1 &&
        credentialTemplateRefs(afterScheme.slice(authorityEnd)).length > 0
      ) {
        ctx.addIssue({
          code: "custom",
          message: `authorized_uris entry "${pattern}" has a placeholder outside the authority; placeholders are only allowed in the host and port`,
          path,
        });
      }
      if (auth.connect !== undefined) {
        ctx.addIssue({
          code: "custom",
          message: `authorized_uris entry "${pattern}" is templated, which is forbidden on an auth declaring connect`,
          path,
        });
      }
      if (auth.type === "oauth2") {
        ctx.addIssue({
          code: "custom",
          message: `authorized_uris entry "${pattern}" is templated, which is forbidden on an oauth2 auth`,
          path,
        });
      }
      for (const ref of refs) {
        if (!declaredFields.has(ref)) {
          ctx.addIssue({
            code: "custom",
            message: `authorized_uris entry "${pattern}" references '${ref}', which is not a credentials.schema property`,
            path,
          });
        } else if (!Array.isArray(requiredFields) || !requiredFields.includes(ref)) {
          ctx.addIssue({
            code: "custom",
            message: `authorized_uris entry "${pattern}" references '${ref}', which is not listed in credentials.schema.required`,
            path,
          });
        }
      }
    });

    // connect.login output gating (§7.7): a delivery.* value template may
    // only reference declared connect outputs. We only enforce the gating
    // when a declarative `login` is present (the AFPS `tool` mode declares
    // its outputs out-of-band via `produces`, which the loose schema doesn't
    // surface here). An oauth2 login declares no outputs — its response is a
    // token response, its credential the oauth2 token bundle — so none of it applies.
    const login = auth.connect?.login;
    if (login && !acquiresByConnectLogin(auth)) {
      const declaredOutputs = new Set(Object.keys(login.outputs ?? {}));
      if (declaredOutputs.size === 0) {
        ctx.addIssue({
          code: "custom",
          message:
            "connect.login must declare at least one `outputs` entry (the injectable result)",
          path: ["auths", authKey, "connect", "login", "outputs"],
        });
      }
      if (login.expires_in_output && !declaredOutputs.has(login.expires_in_output)) {
        ctx.addIssue({
          code: "custom",
          message: `connect.login.expires_in_output '${login.expires_in_output}' is not a declared output`,
          path: ["auths", authKey, "connect", "login", "expires_in_output"],
        });
      }
      for (const name of login.identity_outputs ?? []) {
        if (!declaredOutputs.has(name)) {
          ctx.addIssue({
            code: "custom",
            message: `connect.login.identity_outputs '${name}' is not a declared output`,
            path: ["auths", authKey, "connect", "login", "identity_outputs"],
          });
        }
      }
      // §7.7 gating: every {$credential.<field>} reference in delivery must
      // be a declared output.
      if (declaredOutputs.size > 0) {
        for (const ref of collectDeliveryCredentialRefs(auth.delivery)) {
          if (!declaredOutputs.has(ref)) {
            ctx.addIssue({
              code: "custom",
              message: `delivery references '${ref}', which is not a declared connect output — delivery.* may only reference injectable outputs (AFPS §7.7)`,
              path: ["auths", authKey, "delivery"],
            });
          }
        }
      }
    }

    // (2) required_scopes ⊆ scope_catalog.
    if (auth.scope_catalog && auth.required_scopes) {
      const catalog = new Set(auth.scope_catalog.map((s) => s.value));
      for (const s of auth.required_scopes) {
        if (!catalog.has(s)) {
          ctx.addIssue({
            code: "custom",
            message: `required scope "${s}" is not declared in scope_catalog`,
            path: ["auths", authKey, "required_scopes"],
          });
        }
      }
    }

    // (3) implies targets exist; no self-imply.
    if (auth.scope_catalog) {
      const catalog = new Set(auth.scope_catalog.map((s) => s.value));
      for (const entry of auth.scope_catalog) {
        for (const target of entry.implies ?? []) {
          if (target === entry.value) {
            ctx.addIssue({
              code: "custom",
              message: `scope_catalog entry "${entry.value}" cannot imply itself`,
              path: ["auths", authKey, "scope_catalog"],
            });
          } else if (!catalog.has(target)) {
            ctx.addIssue({
              code: "custom",
              message: `scope_catalog entry "${entry.value}" implies "${target}" which is not in the catalog`,
              path: ["auths", authKey, "scope_catalog"],
            });
          }
        }
      }
    }
  }

  // (4) tools_policy.{name} cross-field validation. `required_scopes` is a
  // per-auth map `{ <auth_key>: string[] }` — every key MUST be a declared
  // auth, and each auth's scopes MUST be ⊆ that auth's `scope_catalog`.
  if (manifest.tools_policy) {
    const authKeys = new Set(Object.keys(auths));
    for (const [toolName, tool] of Object.entries(manifest.tools_policy)) {
      const requiredScopes = tool.required_scopes;
      if (!requiredScopes) continue;
      for (const [authKey, scopes] of Object.entries(requiredScopes)) {
        if (!authKeys.has(authKey)) {
          ctx.addIssue({
            code: "custom",
            message: `tools_policy.${toolName}.required_scopes key "${authKey}" does not match any auths.{key}`,
            path: ["tools_policy", toolName, "required_scopes", authKey],
          });
          continue;
        }
        const auth = auths[authKey];
        if (!auth?.scope_catalog) continue;
        const catalog = new Set(auth.scope_catalog.map((s) => s.value));
        for (const s of scopes) {
          if (!catalog.has(s)) {
            ctx.addIssue({
              code: "custom",
              message: `tools_policy.${toolName}.required_scopes contains "${s}" not declared in auths.${authKey}.scope_catalog`,
              path: ["tools_policy", toolName, "required_scopes", authKey],
            });
          }
        }
      }
    }
  }

  // (5) `_meta["dev.appstrate/api"]` (api_call vendor extension): every opted-in
  // auth key MUST reference a declared `auths.{key}`, and `upload_protocols`
  // (when present) MUST be an array of non-empty strings.
  const apiMeta = (manifest as { _meta?: Record<string, unknown> })._meta?.[API_META_KEY] as
    { auths?: unknown } | undefined;
  if (apiMeta !== undefined) {
    const metaAuths = apiMeta.auths;
    if (!metaAuths || typeof metaAuths !== "object" || Array.isArray(metaAuths)) {
      ctx.addIssue({
        code: "custom",
        message: `_meta["${API_META_KEY}"].auths must be an object keyed by auth name`,
        path: ["_meta", API_META_KEY, "auths"],
      });
    } else {
      const authKeys = Object.keys(auths);
      for (const [metaAuthKey, entry] of Object.entries(metaAuths as Record<string, unknown>)) {
        if (!authKeys.includes(metaAuthKey)) {
          ctx.addIssue({
            code: "custom",
            message: `_meta["${API_META_KEY}"].auths."${metaAuthKey}" does not match any auths.{key}`,
            path: ["_meta", API_META_KEY, "auths", metaAuthKey],
          });
          continue;
        }
        const up = (entry as { upload_protocols?: unknown } | null)?.upload_protocols;
        if (up !== undefined) {
          if (!Array.isArray(up) || up.some((v) => typeof v !== "string" || v.length === 0)) {
            ctx.addIssue({
              code: "custom",
              message: `_meta["${API_META_KEY}"].auths."${metaAuthKey}".upload_protocols must be an array of non-empty strings`,
              path: ["_meta", API_META_KEY, "auths", metaAuthKey, "upload_protocols"],
            });
          }
        }
      }
      const optedInAuthKeys = Object.keys(metaAuths as Record<string, unknown>).filter((key) =>
        authKeys.includes(key),
      );
      if (optedInAuthKeys.length > 1) {
        try {
          assertUniqueApiToolAuthTokens(optedInAuthKeys);
        } catch (error) {
          ctx.addIssue({
            code: "custom",
            message: error instanceof Error ? error.message : "api tool auth-token collision",
            path: ["_meta", API_META_KEY, "auths"],
          });
        }
      }
    }
  }

  // (5b) `_meta["dev.appstrate/platform"]` (runtime binding): only on an unauthenticated
  // `remote` integration — the runtime authenticates to its own endpoint, so an auth would never
  // be used, and only a remote source has an MCP endpoint to bind.
  if (isRuntimeBoundIntegration(manifest)) {
    if (manifest.auths !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: `_meta["${PLATFORM_META_KEY}"] requires an integration without auths`,
        path: ["auths"],
      });
    }
    if (manifest.source?.kind !== "remote") {
      ctx.addIssue({
        code: "custom",
        message: `_meta["${PLATFORM_META_KEY}"] requires source.kind "remote"`,
        path: ["source", "kind"],
      });
    }
  }

  // (6) `default_tools` (Appstrate extension, not in the AFPS spec) — the tool selection an agent
  // inherits when it depends on this integration but omits `integrations_configuration.<id>`.
  //   - `"*"` requires `allow_undeclared_tools: true` (same gate as an agent's
  //     wildcard selection — a default cannot grant the passthrough surface the
  //     integration author did not opt into).
  //   - an array MUST contain strings; a `none` source's entries are also
  //     judged here (`unexposedDefaultTools`, which states what is judged where).
  const defaultTools = (manifest as { default_tools?: unknown }).default_tools;
  if (defaultTools !== undefined) {
    if (isToolsWildcard(defaultTools)) {
      if (!allowsUndeclaredTools(manifest)) {
        ctx.addIssue({
          code: "custom",
          message:
            'default_tools "*" requires allow_undeclared_tools: true — a wildcard default cannot grant the full upstream surface unless the integration explicitly authorizes it',
          path: ["default_tools"],
        });
      }
    } else if (!Array.isArray(defaultTools) || defaultTools.some((v) => typeof v !== "string")) {
      ctx.addIssue({
        code: "custom",
        message: 'default_tools must be an array of tool names or the wildcard "*"',
        path: ["default_tools"],
      });
    } else if (manifest.source?.kind === "none") {
      for (const issue of unexposedDefaultTools(manifest)) {
        ctx.addIssue({ code: "custom", ...issue });
      }
    }
  }
});

/**
 * The AFPS integration manifest type. Re-exported from
 * `@afps-spec/schema` (the base structural type — the Appstrate superRefine
 * above adds cross-field validation without changing the shape).
 */
export type IntegrationManifest = AfpsIntegrationManifest;

/** The inline run declaration of a `local` source (`source.server`, AFPS §7.1). */
export type LocalServer = Extract<
  NonNullable<AfpsIntegrationManifest["source"]>,
  { kind: "local" }
>["server"];

/**
 * The `source.server` of a `local` integration; `null` for any other source or when the
 * declaration is missing / malformed (a draft being edited): no `type`, `entry_point`, or
 * `mcp_config` object with a string `command`.
 */
export function getLocalServer(manifest: unknown): LocalServer | null {
  const source = (manifest as { source?: { kind?: unknown; server?: unknown } } | null)?.source;
  if (source?.kind !== "local") return null;
  const server = source.server as
    { type?: unknown; entry_point?: unknown; mcp_config?: unknown } | null | undefined;
  if (!server || typeof server !== "object" || Array.isArray(server)) return null;
  if (typeof server.type !== "string" || typeof server.entry_point !== "string") return null;
  const config = server.mcp_config as { command?: unknown } | null | undefined;
  if (!config || typeof config !== "object" || Array.isArray(config)) return null;
  if (typeof config.command !== "string") return null;
  return server as LocalServer;
}

/**
 * The literal `source.server.mcp_config.env` entries of a `local` integration (AFPS §7.1: literal
 * values only — credentials reach the server through the auth's `delivery.env` / `delivery.files`,
 * which win over these at spawn). Non-string values are skipped; `{}` when the source is not
 * local, the declaration is malformed, or no env is declared.
 */
export function getLocalServerEnv(manifest: unknown): Record<string, string> {
  const env: unknown = getLocalServer(manifest)?.mcp_config.env;
  if (!env || typeof env !== "object" || Array.isArray(env)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

/** A tool of a local server's catalog: its name, and what it declares of its definition. */
export interface LocalServerCatalogTool {
  name: string;
  description?: string;
  /** The tool's JSON Schema for its arguments (MCP `inputSchema`), when the manifest declares it. */
  input_schema?: Record<string, unknown>;
}

const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The tool catalog of a `local` integration (`source.server.tools`, AFPS §7.1); `undefined` when
 * the source is not local or the declaration carries no `tools`. An `input_schema` that is not a
 * JSON object is left out of its entry (the write paths refuse it: {@link findInvalidLocalToolSchemas}).
 */
export function getLocalServerTools(
  manifest: unknown,
): ReadonlyArray<LocalServerCatalogTool> | undefined {
  const tools = (getLocalServer(manifest) as { tools?: unknown } | null)?.tools;
  if (!Array.isArray(tools)) return undefined;
  return tools
    .filter(
      (t): t is LocalServerCatalogTool =>
        !!t && typeof t === "object" && typeof (t as { name?: unknown }).name === "string",
    )
    .map(({ input_schema, ...rest }) =>
      isJsonObject(input_schema) ? { ...rest, input_schema } : rest,
    );
}

/** A tool of a local server as an upstream MCP tool, the shape its `tools/list` answers. */
export interface DeclaredLocalTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

/**
 * The definitions a `local` integration's manifest declares for its server's tools, or `null`
 * unless the catalog is not empty and EVERY entry declares an `input_schema`: a partly declared
 * catalog says nothing about the tools it leaves out.
 */
export function getDeclaredLocalToolDefinitions(manifest: unknown): DeclaredLocalTool[] | null {
  const tools = getLocalServerTools(manifest);
  if (!tools || tools.length === 0) return null;
  const definitions: DeclaredLocalTool[] = [];
  for (const tool of tools) {
    if (!tool.input_schema) return null;
    definitions.push({
      name: tool.name,
      ...(typeof tool.description === "string" ? { description: tool.description } : {}),
      inputSchema: tool.input_schema,
    });
  }
  return definitions;
}

/**
 * Build rule for a system package: its `source.server.tools` entries all declare an
 * `input_schema` or none does (a partly declared catalog announces nothing, silently).
 */
export function findPartlyDeclaredToolSchemas(manifest: unknown): {
  path: IssuePath;
  message: string;
}[] {
  const tools = getLocalServerTools(manifest);
  if (!tools) return [];
  const missing = tools.filter((tool) => !tool.input_schema).map((tool) => tool.name);
  if (missing.length === 0 || missing.length === tools.length) return [];
  return [
    {
      path: ["source", "server", "tools"],
      message: `input_schema is declared on some tools but not on ${missing.join(", ")}: declare it on every tool or on none`,
    },
  ];
}

/** Build rule: a `source.server.tools` entry's `input_schema` must be a JSON object. */
export function findInvalidLocalToolSchemas(manifest: unknown): {
  path: IssuePath;
  message: string;
}[] {
  const tools = (getLocalServer(manifest) as { tools?: unknown } | null)?.tools;
  if (!Array.isArray(tools)) return [];
  return tools.flatMap((tool: unknown, index) => {
    const schema = (tool as { input_schema?: unknown } | null)?.input_schema;
    return schema === undefined || isJsonObject(schema)
      ? []
      : [
          {
            path: ["source", "server", "tools", index, "input_schema"],
            message: "input_schema must be a JSON Schema object",
          },
        ];
  });
}

export function getIntegrationSourceKind(
  manifest: IntegrationManifest,
): IntegrationSourceKind | undefined {
  const kind = manifest.source?.kind;
  return kind === "local" || kind === "remote" || kind === "none" ? kind : undefined;
}

/**
 * `transport` is checked against AFPS §7.1's enum so no caller is tempted to coerce an unknown one
 * to HTTP. The schema parse already refuses it; this keeps the type honest, it is not the gate.
 */
export function getRemoteSource(
  manifest: IntegrationManifest,
): { url: string; transport: "streamable-http" | "sse" } | null {
  const source = manifest.source;
  if (source?.kind !== "remote" || !source.remote) return null;
  const { url, transport } = source.remote;
  if (typeof url !== "string") return null;
  if (transport !== "streamable-http" && transport !== "sse") return null;
  return { url, transport };
}

/**
 * WRITE-path refusal of the `sse` transport: AFPS allows it, the platform opens remote MCP servers
 * over Streamable HTTP only. A stored manifest declaring it stays readable; a run refuses it.
 */
export function findUnsupportedRemoteTransport(
  manifest: unknown,
): { path: IssuePath; message: string }[] {
  if (!isPlainObject(manifest)) return [];
  if (getRemoteSource(manifest as unknown as IntegrationManifest)?.transport !== "sse") return [];
  return [
    {
      path: ["source", "remote", "transport"],
      message:
        'the "sse" transport is not supported: set "streamable-http" and the server\'s Streamable HTTP URL',
    },
  ];
}

/**
 * Narrowed view of a single auth method's `delivery` (AFPS §7.6). The
 * canonical schema is `looseObject` so the fields are optional/unknown at the
 * type level; this is the subset the gating + ref-collection helpers read.
 */
interface DeliveryView {
  http?: { value?: string };
  env?: Record<string, { value?: string }>;
  files?: Record<string, { value?: string }>;
}

/**
 * List the templates and runtime expressions the platform cannot evaluate: a `{$…}` other than
 * `{$credential.<field>}` or a declared `{$variable.<name>}` in a delivery template (http, env,
 * files) or in `authorized_uris`, and a `connect.login` expression outside
 * {@link loginBlockIssues}. A WRITE-path policy, not part of
 * {@link integrationManifestSchema}; rendering and the login engine refuse the same at run time.
 */
export function findUnevaluableExpressions(manifest: unknown): AuthManifestIssue[] {
  const m = manifest as { auths?: unknown; variables?: { schema?: { properties?: unknown } } };
  const auths = m?.auths;
  if (typeof auths !== "object" || auths === null) return [];
  const properties = m.variables?.schema?.properties;
  const declaredVariables = new Set(
    typeof properties === "object" && properties !== null ? Object.keys(properties) : [],
  );
  const found: AuthManifestIssue[] = [];
  for (const [authKey, raw] of Object.entries(auths)) {
    const auth = (raw ?? {}) as {
      delivery?: DeliveryView;
      authorized_uris?: unknown;
      connect?: { login?: LoginBlockView };
    };
    const push = (message: string, at: IssuePath) =>
      found.push({
        authKey,
        path: ["auths", authKey, ...at],
        message: `${message} — the platform does not evaluate it (AFPS §7.6/§7.7)`,
      });
    const delivery = auth.delivery;
    const uris = Array.isArray(auth.authorized_uris) ? auth.authorized_uris : [];
    const templates: [string | undefined, IssuePath][] = [
      [delivery?.http?.value, ["delivery", "http", "value"]],
      ...(["env", "files"] as const).flatMap((kind) =>
        Object.entries(delivery?.[kind] ?? {}).map(([k, e]): [string | undefined, IssuePath] => [
          e?.value,
          ["delivery", kind, k],
        ]),
      ),
      ...uris.map((u, i): [string | undefined, IssuePath] => [
        typeof u === "string" ? u : undefined,
        ["authorized_uris", i],
      ]),
    ];
    const login = auth.connect?.login;
    const undeclaredVariables = (template: string | undefined, at: IssuePath) => {
      for (const name of variableRefs(template ?? "")) {
        if (!declaredVariables.has(name)) {
          push(`'{$variable.${name}}' names no declared connection variable`, at);
        }
      }
    };
    for (const [template, at] of templates) {
      for (const expr of unsupportedTemplateExpressions(template ?? "")) {
        push(`'${expr}' is neither a {$credential.<field>} nor a {$variable.<name>} reference`, at);
      }
      undeclaredVariables(template, at);
    }
    for (const issue of login ? loginBlockIssues(login) : []) {
      push(issue.message, ["connect", "login", ...issue.path]);
    }
  }
  return found;
}

/**
 * Every credential field name a `delivery.{http,env,files}` block references
 * via a `{$credential.<field>}` template. Used to enforce the §7.7 gating
 * rule: a connect auth's delivery may only reference declared `outputs`.
 */
function collectDeliveryCredentialRefs(delivery: DeliveryView | undefined): string[] {
  if (!delivery) return [];
  const refs: string[] = [];
  refs.push(...credentialTemplateRefs(delivery.http?.value ?? ""));
  for (const entry of Object.values(delivery.env ?? {})) {
    refs.push(...credentialTemplateRefs(entry.value ?? ""));
  }
  for (const entry of Object.values(delivery.files ?? {})) {
    refs.push(...credentialTemplateRefs(entry.value ?? ""));
  }
  return refs;
}

// ─────────────────────────────────────────────
// Install-time helpers (niveau 2 scope model)
// ─────────────────────────────────────────────

/**
 * Tool name the generic credential-injecting capability is exposed under
 * (before the `{namespace}__` prefix the sidecar's McpHost applies). Constant
 * so the spawn resolver, the McpHost allowlist, and the agent editor agree.
 */
export const API_CALL_TOOL_NAME = SHARED_API_CALL_TOOL_NAME;

/**
 * Tool name the chunked/resumable upload capability is exposed under (before
 * the run's `{namespace}__` prefix). Companion of {@link API_CALL_TOOL_NAME}:
 * a run's loop advertises it for every api_call auth whose
 * `_meta["dev.appstrate/api"].auths.{key}.upload_protocols` is non-empty, and
 * the agent-side Pi extension drives it by dispatching each chunk through the
 * sibling `api_call` tool.
 */
export const API_UPLOAD_TOOL_NAME = SHARED_API_UPLOAD_TOOL_NAME;

/**
 * Derive the `api_upload` companion name from an api_call tool name:
 * `api_call` → `api_upload`, `api_call__{authToken}` →
 * `api_upload__{authToken}`.
 * The platform catalog and a run's loop (`apiUploadToolDescriptor`,
 * `@appstrate/afps-runtime/resolvers/upload`) both name the pair through it. Runtime dispatch resolves the
 * sibling from trusted `_meta` identity within the tool's host namespace.
 */
export function apiUploadToolNameFor(apiCallToolName: string): string {
  return deriveApiUploadToolName(apiCallToolName);
}

/**
 * Names of MCP tools the integration declares POLICY for in its top-level
 * `tools_policy` record. Empty when the integration didn't opt into per-tool
 * metadata. For a `local` source this is NOT the catalog of exposed tools —
 * that is `source.server.tools`, and `tools_policy` a sparse policy table over it.
 * For any other source these names are the base of the catalog
 * {@link resolveIntegrationToolCatalog} resolves.
 */
export function getDeclaredToolNames(
  manifest: Pick<IntegrationManifest, "tools_policy">,
): string[] {
  return manifest.tools_policy ? Object.keys(manifest.tools_policy) : [];
}

/**
 * An unauthenticated integration (AFPS §7.2): it omits `auths`, so it injects no credential and
 * binds no connection — `required: true` asks nothing of it.
 */
export function isUnauthenticatedIntegration(
  manifest: Pick<IntegrationManifest, "auths">,
): boolean {
  return manifest.auths === undefined;
}

/**
 * The {@link ConnectionRequirement} {@link CONNECTION_META_KEY} states, `null` when it states none
 * or the manifest breaks {@link findInvalidConnectionRequirement} (a stored manifest may).
 */
export function declaredConnectionRequirement(
  manifest: Pick<IntegrationManifest, "auths" | "source" | "_meta"> | null | undefined,
): ConnectionRequirement | null {
  if (!manifest) return null;
  const declared = connectionMetaSchema.safeParse(metaValue(manifest, CONNECTION_META_KEY)).data
    ?.requirement;
  return declared !== undefined && connectionRequirementIssue(manifest, declared) === null
    ? declared
    : null;
}

/**
 * The integration's {@link ConnectionRequirement}, `null` when it states none: the
 * {@link declaredConnectionRequirement}, else `required` when an auth carries the per-auth
 * `_meta["dev.appstrate/auth"].required: true`.
 */
export function connectionRequirement(
  manifest: Pick<IntegrationManifest, "auths" | "source" | "_meta"> | null | undefined,
): ConnectionRequirement | null {
  if (!manifest) return null;
  return (
    declaredConnectionRequirement(manifest) ??
    (Object.values(manifest.auths ?? {}).some(appstrateAuthRequired) ? "required" : null)
  );
}

/** The integration's connection is `optional` ({@link connectionRequirement}). */
export function isConnectionOptional(
  manifest: Pick<IntegrationManifest, "auths" | "source" | "_meta">,
): boolean {
  return connectionRequirement(manifest) === "optional";
}

function connectionRequirementIssue(
  manifest: unknown,
  requirement: ConnectionRequirement,
): string | null {
  const m = manifest as {
    auths?: unknown;
    source?: { kind?: unknown; remote?: { url?: unknown } };
  };
  const field = `_meta["${CONNECTION_META_KEY}"].requirement "${requirement}"`;
  if (m.auths === undefined) {
    return `${field} requires at least one auth: an integration without auths binds no connection`;
  }
  if (requirement === "required") return null;
  if (m.source?.kind !== "remote") return `${field} requires source.kind "remote"`;
  const required = isPlainObject(m.auths)
    ? Object.keys(m.auths).find((key) =>
        appstrateAuthRequired((m.auths as Record<string, unknown>)[key]),
      )
    : undefined;
  if (required !== undefined) {
    return `${field} contradicts auth '${required}' marked _meta["${AUTH_META_KEY}"].required: true`;
  }
  if (isVariableTemplate(m.source.remote?.url)) {
    return `${field} requires a source.remote.url without variables: without a connection it does not render`;
  }
  return null;
}

/**
 * WRITE-path rule of {@link CONNECTION_META_KEY}: `{ requirement }` and nothing else; either value
 * needs auths; `optional` needs a remote source, no auth marked required, a fixed URL.
 */
export function findInvalidConnectionRequirement(
  manifest: unknown,
): { path: IssuePath; message: string }[] {
  const value = metaValue(manifest, CONNECTION_META_KEY);
  if (value === undefined) return [];
  const path: IssuePath = ["_meta", CONNECTION_META_KEY];
  const parsed = connectionMetaSchema.safeParse(value);
  if (!parsed.success) {
    return parsed.error.issues.map((issue) => ({
      path: [...path, ...issue.path.map(String)],
      message: issue.message,
    }));
  }
  if (parsed.data.requirement === undefined) return [];
  const issue = connectionRequirementIssue(manifest, parsed.data.requirement);
  return issue === null ? [] : [{ path: [...path, "requirement"], message: issue }];
}

/**
 * The integration a publisher recommends in place of this one, by package id; `null` when the
 * manifest names none, or names it wrong. An announcement alone: nothing is refused, redirected or
 * switched because of it, and an agent that uses this integration keeps it.
 */
export function replacedByIntegration(manifest: unknown): string | null {
  return (
    replacedByMetaSchema.safeParse(metaValue(manifest, REPLACED_BY_META_KEY)).data?.integration ??
    null
  );
}

/**
 * WRITE-path rule of {@link replacedByIntegration}: `{ integration }` and nothing else, another
 * package's id. Whether that package exists is not judged: it may be published later.
 */
export function findInvalidReplacement(manifest: unknown): { path: IssuePath; message: string }[] {
  const value = metaValue(manifest, REPLACED_BY_META_KEY);
  if (value === undefined) return [];
  const path: IssuePath = ["_meta", REPLACED_BY_META_KEY];
  const parsed = replacedByMetaSchema.safeParse(value);
  if (!parsed.success) {
    return parsed.error.issues.map((issue) => ({
      path: [...path, ...issue.path.map(String)],
      message: issue.message,
    }));
  }
  return parsed.data.integration === (manifest as { name?: unknown }).name
    ? [{ path: [...path, "integration"], message: "an integration cannot replace itself" }]
    : [];
}

/**
 * An unauthenticated integration's `variables` (AFPS §7.2, §7.12): their values live on a
 * connection, which this platform creates only on an auth method. A WRITE-path refusal.
 */
export function findConnectionlessVariables(
  manifest: unknown,
): { path: IssuePath; message: string }[] {
  const m = manifest as { auths?: unknown; variables?: unknown } | null;
  if (m === null || m.auths !== undefined || m.variables === undefined) return [];
  return [
    {
      path: ["variables"],
      message:
        "an integration without auths cannot declare variables: their values live on a connection, and this platform creates connections only on an auth method",
    },
  ];
}

/**
 * The set of auth keys a manifest currently declares — the single source for
 * the "orphaned-auth" guard. A connection whose `authKey` is not in this set
 * can never produce a delivery plan (the spawn resolver matches connection →
 * auth by key), so it must not be offered in the picker nor auto-picked at run
 * time. Returns `null` when there is NO constraint to apply — either the
 * manifest is absent/unfetchable, or it declares zero auths — so every caller
 * treats `null` as "don't filter" and the empty-auths edge can't silently drop
 * every candidate. Callers keep their own row shape; this owns the key set +
 * null semantics so the two filter sites (runtime resolver + picker verdict)
 * can't drift apart.
 */
export function manifestAuthKeySet(
  manifest: IntegrationManifest | null | undefined,
): Set<string> | null {
  if (!manifest) return null;
  const keys = Object.keys(manifest.auths ?? {});
  return keys.length === 0 ? null : new Set(keys);
}

/**
 * True when the integration cannot operate without a connection: its {@link connectionRequirement}
 * is `required`, stated by `_meta["dev.appstrate/connection"].requirement` or by an auth marked
 * `_meta["dev.appstrate/auth"].required: true` (set on ~all system integrations). The run
 * connection-resolver uses it to keep such an integration ACTIVE even when the agent selected no
 * tools/scopes (otherwise the "inert" skip would let the run launch without ever demanding a
 * connection).
 */
export function manifestHasRequiredAuth(manifest: IntegrationManifest | null | undefined): boolean {
  return connectionRequirement(manifest) === "required";
}

/**
 * The login tools ({@link connectToolName}) of all auths. Auto-hidden from the agent surface:
 * the platform runs them to acquire a credential, they are not agent capabilities.
 */
export function getConnectToolNames(manifest: IntegrationManifest): string[] {
  return Object.values(manifest.auths ?? {}).flatMap((auth) => connectToolName(auth) ?? []);
}

/**
 * Effective per-tool policy as carried in `integration.tools_policy[name]`.
 * Wire-bound (snake_case): this rides the `IntegrationDetail.tool_catalog`
 * HTTP payload verbatim and the frontend reads `policy.required_scopes`.
 */
export interface IntegrationToolPolicy {
  /** Per-auth scopes the tool requires: `{ <auth_key>: scopes[] }`. */
  required_scopes?: Readonly<Record<string, readonly string[]>>;
}

/** One entry in the resolved agent-facing tool catalog. */
export interface IntegrationToolCatalogEntry {
  name: string;
  description?: string;
  /** Present iff `integration.tools_policy[name]` declared metadata for this tool. */
  policy?: IntegrationToolPolicy;
}

export interface ResolveIntegrationToolCatalogInput {
  integration: IntegrationManifest;
  /**
   * The tools the running server listed (`tools/list`), when the caller holds them and the
   * manifest lets them stand for the catalog (a remote source with `allow_undeclared_tools`).
   * Omitted, the catalog is the manifest's: `source.server.tools` for a local source, else the
   * `tools_policy` keys.
   */
  listedTools?: ReadonlyArray<{ name: string; description?: string }>;
}

/**
 * Whether the integration authorizes the tools its server lists beyond `tools_policy`
 * (AFPS §7.8 `allow_undeclared_tools: true`); `false` when absent or malformed.
 */
export function allowsUndeclaredTools(manifest: object): boolean {
  return (manifest as { allow_undeclared_tools?: unknown }).allow_undeclared_tools === true;
}

/**
 * Single source of truth for what the agent's picker sees and what
 * `tools/list` exposes at runtime. Resolution:
 *
 *   1. Base catalog (the integration's own surface)
 *      - local + `source.server.tools` declared → those entries
 *      - otherwise          → `integration.tools_policy` keys (sparse fallback)
 *   1b. Append api_call tool(s) from `_meta["dev.appstrate/api"]` (additive —
 *       orthogonal to source kind; a `none` source contributes only these),
 *       each with its `api_upload` companion when the auth declared
 *       `upload_protocols`
 *   2. Subtract `integration.hidden_tools` (explicit opt-out). Hiding an
 *      `api_call` also hides its dependent `api_upload` companion; hiding the
 *      companion alone leaves `api_call` available.
 *   3. Subtract `getConnectToolNames` (auto-hide the login tools)
 *   4. Attach policy from `integration.tools_policy[name]` when present
 */
export function resolveIntegrationToolCatalog(
  input: ResolveIntegrationToolCatalogInput,
): IntegrationToolCatalogEntry[] {
  const { integration, listedTools } = input;

  // Step 1 — the integration's own MCP catalog
  const serverTools = listedTools ?? getLocalServerTools(integration);
  let base: IntegrationToolCatalogEntry[];
  if (serverTools !== undefined) {
    base = serverTools.map((t) => ({ name: t.name, description: t.description }));
  } else {
    base = getDeclaredToolNames(integration).map((name) => ({ name }));
  }

  // Step 1b — append api_call tool(s) (vendor extension, additive), each
  // followed by its `api_upload` companion when the auth declared
  // `upload_protocols`. The companion is what the sidecar actually advertises
  // (`makeApiUploadTool`), so omitting it here would leave the catalog — and
  // therefore the picker and the agent-import validator — narrower than the
  // runtime surface.
  const apiCallConfigs = getApiCallConfigs(integration);
  const syntheticApiEntries = apiCallConfigs.flatMap((config) =>
    config.uploadToolName
      ? [{ name: config.toolName }, { name: config.uploadToolName }]
      : [{ name: config.toolName }],
  );
  const syntheticApiNames = new Set(syntheticApiEntries.map((entry) => entry.name));
  // Synthetic capability names are reserved only when the integration opts
  // into that exact capability. Give the trusted surface canonical precedence
  // over a same-named native MCP tool instead of advertising an ambiguous
  // duplicate or an unselectable `_2`.
  base = [
    ...base.filter(
      (entry) =>
        !syntheticApiNames.has(entry.name) &&
        !syntheticApiNames.has(normaliseMcpToolBody(entry.name)),
    ),
    ...syntheticApiEntries,
  ];

  // Step 2+3 — hide set (explicit + auto)
  const hidden = hiddenToolNames(integration, apiCallConfigs);

  // Step 4 — attach policy from the sparse `tools_policy{}` table
  const policyTable = integration.tools_policy ?? {};
  const out: IntegrationToolCatalogEntry[] = [];
  for (const entry of base) {
    if (hidden.has(entry.name)) continue;
    const raw = policyTable[entry.name];
    if (!raw) {
      out.push(entry);
      continue;
    }
    out.push({
      ...entry,
      policy: {
        required_scopes: raw.required_scopes as IntegrationToolPolicy["required_scopes"],
      },
    });
  }
  return out;
}

/** Names the platform withholds from every surface: `hidden_tools`, connect primitives, hidden uploads. */
export function hiddenToolNames(
  integration: IntegrationManifest,
  apiCallConfigs: readonly ApiCallConfig[] = getApiCallConfigs(integration),
): Set<string> {
  const hidden = new Set<string>([
    ...(integration.hidden_tools ?? []),
    ...getConnectToolNames(integration),
  ]);
  // Hiding an `api_call` hides its `api_upload`.
  for (const config of apiCallConfigs) {
    for (const name of apiCallGrant(config, "*", hidden).lost) hidden.add(name);
  }
  return hidden;
}

/** One resolved `api_call` capability — a single opted-in auth. */
export interface ApiCallConfig {
  /** The `auths.{key}` whose credential this api_call tool injects. */
  authKey: string;
  /**
   * Agent-facing tool name (before the sidecar's `{namespace}__` prefix).
   * `api_call` when the integration opts in exactly one auth;
   * `api_call__{authToken}` when it opts in several.
   */
  toolName: string;
  /** Upload-protocol identifiers (open set; reserved values in RESERVED_INTEGRATION_UPLOAD_PROTOCOLS). */
  uploadProtocols: string[];
  /**
   * Agent-facing name of the `api_upload` companion tool, present iff
   * {@link ApiCallConfig.uploadProtocols} is non-empty — i.e. exactly when the
   * sidecar advertises it. Absent otherwise, so callers never surface a tool
   * the runtime won't serve.
   */
  uploadToolName?: string;
}

/** Read `_meta["dev.appstrate/api"].auths` as a raw record (or undefined). */
function readApiMetaAuths(
  manifest: IntegrationManifest,
): Record<string, { upload_protocols?: unknown } | null> | undefined {
  const meta = (manifest as { _meta?: Record<string, unknown> })._meta;
  const api = meta?.[API_META_KEY] as { auths?: unknown } | undefined;
  const auths = api?.auths;
  if (!auths || typeof auths !== "object" || Array.isArray(auths)) return undefined;
  return auths as Record<string, { upload_protocols?: unknown } | null>;
}

/**
 * Resolve every `api_call` capability an integration exposes, driven entirely
 * by the `_meta["dev.appstrate/api"].auths` vendor extension — orthogonal to
 * `source.kind`, so an integration with a `local`/`remote` MCP server can ALSO
 * expose api_call. Returns `[]` when the integration declares none.
 *
 * Each opted-in auth must reference a declared `auths.{key}`; unknown keys are
 * skipped (the import-time superRefine rejects them, so this is defence in
 * depth for already-stored manifests). Tool naming: a single opted-in auth →
 * `api_call`; multiple → an auth-scoped `api_call__{token}` per auth. Short
 * auth keys remain verbatim; long AFPS-valid keys use a stable bounded token
 * so the fully namespaced MCP name never exceeds the transport limit.
 */
export function getApiCallConfigs(manifest: IntegrationManifest): ApiCallConfig[] {
  const metaAuths = readApiMetaAuths(manifest);
  if (!metaAuths) return [];
  const declaredAuths = manifest.auths ?? {};
  const authKeys = Object.keys(metaAuths).filter((k) => k in declaredAuths);
  if (authKeys.length === 0) return [];
  const single = authKeys.length === 1;
  if (!single) {
    try {
      assertUniqueApiToolAuthTokens(authKeys);
    } catch {
      // The import-time schema reports the exact collision. Already-stored or
      // hand-constructed manifests fail closed by exposing no synthetic tools.
      return [];
    }
  }
  return authKeys.map((authKey) => {
    const raw = metaAuths[authKey]?.upload_protocols;
    const uploadProtocols = Array.isArray(raw)
      ? raw.filter((v): v is string => typeof v === "string" && v.length > 0)
      : [];
    const toolName = apiCallToolNameForAuth(authKey, !single);
    const uploadToolName = uploadProtocols.length > 0 ? apiUploadToolNameFor(toolName) : undefined;
    return {
      authKey,
      toolName,
      uploadProtocols,
      ...(uploadToolName ? { uploadToolName } : {}),
    };
  });
}

/**
 * Read the integration's declared `default_tools` (Appstrate extension — the tools an
 * agent inherits when it depends on the integration but omits
 * `integrations_configuration.<id>` or omits its `tools`). This is a loose
 * field on the integration manifest (validated by {@link integrationManifestSchema}
 * but not yet part of the base structural type), so it is read via a narrowed
 * cast. Returns the wildcard literal `"*"`, a string array, or `undefined` when
 * absent / malformed (defence in depth — the import-time superRefine already
 * rejects malformed values).
 */
export function readDefaultTools(
  manifest: IntegrationManifest,
): readonly string[] | "*" | undefined {
  const raw = (manifest as { default_tools?: unknown }).default_tools;
  if (isToolsWildcard(raw)) return TOOLS_WILDCARD;
  if (Array.isArray(raw) && raw.every((v) => typeof v === "string")) return raw as string[];
  return undefined;
}

/** Whether every key of every `_meta` object `node` carries, at any depth, is Appstrate's own. */
function carriesOnlyAppstrateMeta(node: unknown): boolean {
  if (node === null || typeof node !== "object") return true;
  return Object.entries(node).every(
    ([key, value]) =>
      (key !== "_meta" ||
        Object.keys(value ?? {}).every((k) => k.startsWith(APPSTRATE_META_NAMESPACE))) &&
      carriesOnlyAppstrateMeta(value),
  );
}

/**
 * The `default_tools` names the manifest proves unexposed, each once: one {@link hiddenToolNames}
 * withholds, whatever the source, and one outside {@link resolveIntegrationToolCatalog} where that
 * catalog is known — a `none` source carrying no `_meta` extension but Appstrate's (another
 * vendor's may supply tools), a `local` source declaring `source.server.tools`, and a `remote`
 * source declaring a `tools_policy`, which bounds the default as it bounds an agent's selection.
 */
function unexposedDefaultTools(manifest: IntegrationManifest): {
  path: IssuePath;
  message: string;
}[] {
  const defaults = readDefaultTools(manifest);
  if (defaults === undefined || isToolsWildcard(defaults)) return [];
  const kind = manifest.source?.kind;
  const catalogIsKnown =
    kind === "none"
      ? carriesOnlyAppstrateMeta(manifest)
      : kind === "remote"
        ? getDeclaredToolNames(manifest).length > 0
        : getLocalServerTools(manifest) !== undefined;
  const catalog = new Set(
    resolveIntegrationToolCatalog({ integration: manifest }).map((e) => e.name),
  );
  const hidden = hiddenToolNames(manifest);
  return [...new Set(defaults)]
    .filter((name) => hidden.has(name) || (catalogIsKnown && !catalog.has(name)))
    .map((name) => ({
      path: ["default_tools"],
      message: `default_tools contains "${name}" which is not a tool this integration exposes`,
    }));
}

/** WRITE-path form of {@link unexposedDefaultTools}; none for a structurally invalid manifest. */
export function findUnexposedDefaultTools(manifest: unknown): {
  path: IssuePath;
  message: string;
}[] {
  return afpsIntegrationManifestSchema.safeParse(manifest).success
    ? unexposedDefaultTools(manifest as IntegrationManifest)
    : [];
}

/**
 * Resolve the effective per-integration tool selection for an agent. An
 * explicit agent selection — including an empty array (`[]`, "use zero tools")
 * and the wildcard (`"*"`) — always wins. Only when the agent declared NO
 * selection (`undefined`: no `integrations_configuration.<id>` entry, or one
 * without `tools`) does the integration's declared {@link readDefaultTools}
 * default apply.
 *
 * Precedence: explicit `[]`/`["…"]`/`"*"` ⟶ as-is; `undefined` ⟶ integration
 * `default_tools` (or `undefined` if the integration declares none).
 *
 * This is the selection a run spawns with, and the one OAuth scopes are inferred from
 * ({@link requiredScopesForAgent}): an inherited selection counts as a written one.
 */
export function resolveEffectiveToolSelection(
  agentSelection: readonly string[] | "*" | undefined,
  manifest: IntegrationManifest,
): readonly string[] | "*" | undefined {
  if (agentSelection !== undefined) return agentSelection;
  return readDefaultTools(manifest);
}

/** What a tool selection gets of one `api_call`/`api_upload` pair ({@link apiCallGrant}). */
interface ApiCallGrant {
  call: boolean;
  upload: boolean;
  /** Selected names not served, and the `api_upload` a served `api_call` goes without. */
  lost: string[];
}

/**
 * The one rule on an `api_call`/`api_upload` pair, for the EFFECTIVE `selection`
 * ({@link resolveEffectiveToolSelection}) and the `withheld` names (blocked, hidden). An upload
 * dispatches every chunk through its call, so picking an upload that is not withheld grants the
 * call too, and withholding the call withholds both. `"*"` picks both, `undefined` neither.
 */
export function apiCallGrant(
  { toolName, uploadToolName }: Pick<ApiCallConfig, "toolName" | "uploadToolName">,
  selection: readonly string[] | "*" | undefined,
  withheld: ReadonlySet<string>,
): ApiCallGrant {
  const picks = (name: string) =>
    isToolsWildcard(selection) || (selection?.includes(name) ?? false);
  const uploadPicked = uploadToolName !== undefined && picks(uploadToolName);
  const uploadAllowed = uploadToolName !== undefined && !withheld.has(uploadToolName);
  const call = !withheld.has(toolName) && (picks(toolName) || (uploadPicked && uploadAllowed));
  const upload = call && uploadAllowed;
  const lost: string[] = [];
  if (picks(toolName) && !call) lost.push(toolName);
  if (uploadToolName !== undefined && !upload && (uploadPicked || call)) lost.push(uploadToolName);
  return { call, upload, lost };
}

/** The `api_call` capabilities a tool selection grants, nothing withheld ({@link apiCallGrant}). */
export function selectedApiCallConfigs(
  manifest: IntegrationManifest,
  selection: readonly string[] | "*" | undefined,
): ApiCallConfig[] {
  const nothing = new Set<string>();
  return getApiCallConfigs(manifest).filter((cfg) => apiCallGrant(cfg, selection, nothing).call);
}

/**
 * Which auth keys a connection COULD satisfy for the agent's tool selection —
 * the candidate set for a connection *picker* (run/schedule override UI). It
 * returns the auths a connection MAY satisfy, as opposed to the auths that
 * MUST be connected (install-gating, OAuth scope union, runtime resolver).
 *
 * `tools_policy.{tool}.required_scopes` only *binds a tool's scopes to an auth*
 * (per-auth map) for consent inference — it is NOT an exclusivity lock. No
 * tool→auth hard-lock is modelled today, so any declared auth (e.g. a `pat`
 * alternative alongside `oauth`) can serve any selected tool. The picker must
 * therefore offer every declared auth, not just a scope-referenced one.
 *
 * An integration that exposes `api_call` ({@link getApiCallConfigs}) is its own
 * selection signal: the agent consumes it through `api_call` with an explicit
 * `auth_key` pin, so it has no MCP tools/scopes to select yet still needs a
 * connection (e.g. a `source.kind: "none"` REST integration). Returns `[]`
 * only when the agent picked zero tools, zero scopes AND the integration
 * exposes no api_call (genuinely declared-but-inert).
 */
export function connectableAuthKeysForAgent(
  manifest: IntegrationManifest,
  agentTools: readonly string[] | "*" | undefined,
  agentScopes?: readonly string[] | undefined,
): string[] {
  const hasSelection =
    isToolsWildcard(agentTools) ||
    (Array.isArray(agentTools) && agentTools.length > 0) ||
    (agentScopes?.length ?? 0) > 0 ||
    getApiCallConfigs(manifest).length > 0;
  if (!hasSelection) return [];
  return manifest.auths ? Object.keys(manifest.auths) : [];
}

/**
 * The oauth scopes an agent's use of (integration, authKey) requires: those its tool selection
 * contributes ({@link scopesContributedByTools}, which reads an absent selection as the
 * integration's `default_tools`) and the ones it selects explicitly. The auth's own
 * `required_scopes` are not an agent's: every connect requests them ({@link authRequiredScopes}).
 *
 * `agentScopes` are filtered to what `authKey`'s own `scope_catalog` declares,
 * because the two ends of that selection are validated against DIFFERENT sets.
 * An agent's `integrations_configuration[id].scopes` names no auth, so
 * {@link validateAgentIntegrationScopes} accepts anything in the UNION of every
 * auth's catalog ({@link getAvailableScopes}); the connect kickoff, in contrast,
 * is per-auth and refuses a scope the TARGET auth does not declare. Unioning a
 * sibling auth's scope in here relayed it as `required_scopes` on the 409, and
 * the kickoff then rejected the platform's own value — a loop nothing in the
 * agent could break. Tool-contributed scopes need no such filter: they are read
 * out of `tools_policy[tool].required_scopes[authKey]`, per-auth by
 * construction. An auth declaring no catalog declares no closed set, so nothing
 * is filtered and the IdP arbitrates at consent time.
 *
 * A tool of `blockedTools` requires nothing; a scope of `agentScopes` is required all the same.
 */
export function requiredScopesForAgent(input: {
  manifest: IntegrationManifest;
  authKey: string;
  agentTools: readonly string[] | "*" | undefined;
  agentScopes: readonly string[] | undefined;
  blockedTools: readonly string[];
}): string[] {
  const viaExplicit = partitionScopesByAuthCatalog(
    input.manifest.auths?.[input.authKey],
    input.agentScopes,
  ).declared;
  return [...new Set([...scopesContributedByTools(input), ...viaExplicit])];
}

/** The scopes every connection of `authKey` is requested with, whatever is selected (AFPS §7.4). */
export function authRequiredScopes(manifest: IntegrationManifest, authKey: string): string[] {
  return manifest.auths?.[authKey]?.required_scopes ?? [];
}

/**
 * The scopes a connection of `authKey` requests when its caller names none: the auth's
 * `required_scopes` and those the integration's `default_tools` require, `blockedTools` aside.
 */
export function defaultConnectionScopes(
  manifest: IntegrationManifest,
  authKey: string,
  blockedTools: readonly string[],
): string[] {
  const viaDefaultTools = scopesContributedByTools({
    manifest,
    authKey,
    agentTools: undefined,
    blockedTools,
  });
  return [...new Set([...authRequiredScopes(manifest, authKey), ...viaDefaultTools])];
}

/**
 * Split `scopes` by membership of ONE auth's `scope_catalog` (§7.4):
 * `declared` in caller order, `undeclared` deduped in caller order.
 *
 * The single definition of catalog membership. Both ends need it and need the
 * same carve-out: an auth declaring no catalog declares no closed set, so
 * everything counts as declared and the IdP arbitrates at consent time.
 * `declared` filters what {@link requiredScopesForAgent} relays; `undeclared`
 * is the connect kickoffs' rejection set.
 *
 * Keyed by ONE auth, never the union: a scope advertised by a SIBLING auth of
 * the same integration is still not requestable here. That is the difference
 * from {@link validateAgentIntegrationScopes}, which validates a selection that
 * names no auth and so unions the catalogs ({@link getAvailableScopes}).
 */
export function partitionScopesByAuthCatalog(
  auth: { scope_catalog?: readonly { value: string }[] } | undefined,
  scopes: readonly string[] | undefined,
): { declared: string[]; undeclared: string[] } {
  if (!scopes || scopes.length === 0) return { declared: [], undeclared: [] };
  const catalog = auth?.scope_catalog;
  if (!catalog || catalog.length === 0) return { declared: [...scopes], undeclared: [] };
  const known = new Set(catalog.map((entry) => entry.value));
  const declared: string[] = [];
  const undeclared = new Set<string>();
  for (const s of scopes) {
    if (known.has(s)) declared.push(s);
    else undeclared.add(s);
  }
  return { declared, undeclared: [...undeclared] };
}

/**
 * Union of `tools_policy[tool].required_scopes[authKey]` across a tool selection: the scopes
 * the auth must be granted for those tools. The wildcard names every `tools_policy` entry (a
 * tool the manifest does not enumerate declares none); an `api_upload` counts as its
 * `api_call`, which every chunk dispatches through. No selection (`undefined`) is the
 * integration's `default_tools` ({@link resolveEffectiveToolSelection}).
 *
 * A tool of `blockedTools` (the blocks holding where the act happens) or a hidden one contributes
 * nothing: no run can call it. Which `api_call` still counts is {@link apiCallGrant}'s.
 */
export function scopesContributedByTools(input: {
  manifest: IntegrationManifest;
  authKey: string;
  agentTools: readonly string[] | "*" | undefined;
  blockedTools: readonly string[];
}): string[] {
  const { manifest, authKey } = input;
  const agentTools = resolveEffectiveToolSelection(input.agentTools, manifest);
  const table = manifest.tools_policy;
  if (!table || agentTools === undefined) return [];
  const withheld = new Set([...input.blockedTools, ...hiddenToolNames(manifest)]);
  const lost = new Set(withheld);
  const calls: string[] = [];
  for (const cfg of getApiCallConfigs(manifest)) {
    const grant = apiCallGrant(cfg, agentTools, withheld);
    if (grant.call) calls.push(cfg.toolName);
    for (const name of grant.lost) lost.add(name);
  }
  const selected = isToolsWildcard(agentTools) ? Object.keys(table) : agentTools;
  const names = [...selected, ...calls].filter((name) => !lost.has(name));
  return [...new Set(names.flatMap((name) => table[name]?.required_scopes?.[authKey] ?? []))];
}

/**
 * Expand granted OAuth scopes through the manifest's `scope_catalog[].implies`
 * hierarchy so a parent grant doesn't appear to be missing its narrower
 * children when computing insufficient-scopes diffs.
 */
export function expandScopesGranted(
  granted: readonly string[],
  manifest: IntegrationManifest,
  authKey: string,
): string[] {
  const catalog = manifest.auths?.[authKey]?.scope_catalog ?? [];
  const impliesBy = new Map<string, readonly string[]>();
  for (const entry of catalog) {
    if (entry.implies?.length) impliesBy.set(entry.value, entry.implies);
  }
  const out = new Set(granted);
  if (impliesBy.size === 0) return [...out];

  const stack = [...granted];
  while (stack.length > 0) {
    for (const child of impliesBy.get(stack.pop()!) ?? []) {
      if (!out.has(child)) {
        out.add(child);
        stack.push(child);
      }
    }
  }
  return [...out];
}

/**
 * The `required` scopes that `granted`, expanded through `scope_catalog[].implies`
 * (see {@link expandScopesGranted}), does not cover. Order of `required` is kept. `offline_access`
 * is never uncovered: whether it yields a refresh token is the authorization server's decision.
 */
export function scopesNotCovered(
  required: readonly string[],
  granted: readonly string[],
  manifest: IntegrationManifest,
  authKey: string,
): string[] {
  const expanded = new Set(expandScopesGranted(granted, manifest, authKey));
  return required.filter((s) => s !== "offline_access" && !expanded.has(s));
}

/** OIDC sign-in scopes and Google's aliases of two of them: they open the person's identity, no data. */
const IDENTITY_SCOPES: ReadonlySet<string> = new Set([
  "openid",
  "profile",
  "email",
  "address",
  "phone",
  "offline_access",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
]);

export function isIdentityScope(scope: string): boolean {
  return IDENTITY_SCOPES.has(scope);
}

/** Whether a grant on `auth` can be judged broader than asked: only an oauth2 catalog says what is extra. */
export function judgesExtraScopes(
  auth: { type: string; scope_catalog?: readonly unknown[] } | undefined,
): boolean {
  return auth?.type === "oauth2" && (auth.scope_catalog?.length ?? 0) > 0;
}

/**
 * The `granted` scopes a consent carried beyond `requested` (expanded as in
 * {@link scopesNotCovered}), identity scopes aside. Never filtered by the catalog: a provider can
 * grant what was consented for another integration of the same OAuth app (Microsoft Entra).
 */
export function scopesUnrequested(
  requested: readonly string[],
  granted: readonly string[],
  manifest: IntegrationManifest,
  authKey: string,
): string[] {
  return scopesNotCovered(granted, requested, manifest, authKey).filter((s) => !isIdentityScope(s));
}

/**
 * Scopes the agent's selected tools/scopes require on `authKey` that the
 * connection's `granted` set lacks. Non-oauth2 auths short-circuit to no gap
 * (they grant access wholesale and carry no scope catalog).
 */
export function missingScopesForConnection(input: {
  manifest: IntegrationManifest;
  authKey: string;
  granted: readonly string[];
  agentTools: readonly string[] | "*" | undefined;
  agentScopes: readonly string[] | undefined;
  blockedTools: readonly string[];
}): string[] {
  if (input.manifest.auths?.[input.authKey]?.type !== "oauth2") return [];
  const required = requiredScopesForAgent(input);
  if (required.length === 0) return [];
  return scopesNotCovered(required, input.granted, input.manifest, input.authKey);
}

/**
 * Union of every OAuth scope advertised across the integration's auths'
 * `scope_catalog`s. Returns `[]` when no auth declares a catalog (the caller
 * then skips catalog enforcement).
 */
export function getAvailableScopes(manifest: IntegrationManifest): readonly string[] {
  if (!manifest.auths) return [];
  const out = new Set<string>();
  for (const auth of Object.values(manifest.auths)) {
    if (auth.scope_catalog) {
      for (const s of auth.scope_catalog) out.add(s.value);
    }
  }
  return [...out];
}

/** Structured validation error returned by {@link validateAgentIntegrationScopes}. */
export interface AgentIntegrationScopeError {
  /** Dotted JSON path into the agent manifest (`integrations.<id>.<field>`). */
  field: string;
  /** Stable machine-readable code consumed by route layer / UI. */
  code:
    | "unknown_tool"
    | "tool_definition_changed"
    | "scope_not_in_catalog"
    | "wildcard_not_authorized"
    | "invalid_format";
  /** Human-readable detail for surfaces that don't translate `code`. */
  message: string;
}

/** The tools of the run itself, which `@appstrate/runner-pi` registers: no manifest selects them. */
export const RUN_OWN_TOOLS: ReadonlySet<string> = new Set([
  "output",
  "publish_file",
  "read_resource",
]);

const LISTED_TOOLS_MAX = 40;

function unknownToolMessage(tool: string, integrationId: string, exposed: ReadonlySet<string>) {
  const refused = `Tool "${tool}" is not exposed by integration ${integrationId}`;
  if (RUN_OWN_TOOLS.has(tool)) {
    return (
      `${refused}: it belongs to the run itself and is never selected, so remove it (every run ` +
      "has `publish_file` and `read_resource`, and `output` when its manifest sets `output.schema`)"
    );
  }
  const names = [...exposed].sort();
  if (names.length === 0) return `${refused}, which exposes none`;
  const more = names.length - LISTED_TOOLS_MAX;
  return (
    `${refused}, which exposes: ${names.slice(0, LISTED_TOOLS_MAX).join(", ")}` +
    (more > 0 ? ` and ${more} more` : "")
  );
}

/**
 * Validate an agent's tool/scope selection against the integration's
 * effective tool catalog and scope_catalog. Returns an array of structured
 * errors — empty means install-valid.
 *
 * Tool validation uses {@link resolveIntegrationToolCatalog} so it sees the
 * `source.server.tools` of a local integration (when declared) rather than
 * the sparse `tools_policy` table (the resolver falls back to its keys).
 *
 * Default semantics:
 *   - A catalog that allows undeclared tools (`allow_undeclared_tools`) → no
 *     tool-name validation: the server's own listing is the authority. A
 *     closed catalog refuses any name it neither declares nor has approved,
 *     including every name when it declares nothing.
 *   - `options.approvedTools`: names the organization approved; they count as known, except a hidden
 *     name ({@link hiddenToolNames}). `options.withheldTools`: names approved only at a definition
 *     the server moved past; refused as `tool_definition_changed` on an open or a closed catalog,
 *     declared or not.
 *   - No `scope_catalog` on any auth → any scope accepted (the IdP is the
 *     ultimate authority at consent time).
 */
export function validateAgentIntegrationScopes(
  selection: Pick<ManifestIntegrationEntry, "id" | "tools" | "scopes">,
  integrationManifest: IntegrationManifest,
  options?: { approvedTools?: readonly string[]; withheldTools?: readonly string[] },
): AgentIntegrationScopeError[] {
  const errors: AgentIntegrationScopeError[] = [];

  if (isToolsWildcard(selection.tools)) {
    // AFPS §4.4 wildcard — the agent opts into every upstream tool. Only
    // valid when the integration explicitly authorizes the pass-through
    // via `allow_undeclared_tools: true` (§7.8).
    if (!allowsUndeclaredTools(integrationManifest)) {
      errors.push({
        field: `integrations_configuration.${selection.id}.tools`,
        code: "wildcard_not_authorized",
        message: `Integration ${selection.id} does not declare allow_undeclared_tools: true — wildcard tools "*" is not permitted`,
      });
    }
  } else if (selection.tools && selection.tools.length > 0) {
    // AFPS §7.1: a `local` or `none` source declaring no tools has no catalog to check against;
    // a remote source, or one of unknown kind, declaring none is a closed empty catalog.
    const catalog = resolveIntegrationToolCatalog({ integration: integrationManifest });
    const sourceKind = getIntegrationSourceKind(integrationManifest);
    const catalogIsEmptyAdvisory =
      (sourceKind === "local" || sourceKind === "none") && catalog.length === 0;
    const hidden = hiddenToolNames(integrationManifest);
    const allowed =
      !allowsUndeclaredTools(integrationManifest) && !catalogIsEmptyAdvisory
        ? new Set([
            ...catalog.map((e) => e.name),
            ...(options?.approvedTools ?? []).filter((name) => !hidden.has(name)),
          ])
        : null;
    const withheld = new Set(options?.withheldTools ?? []);
    for (const tool of selection.tools) {
      if (withheld.has(tool)) {
        errors.push({
          field: `integrations_configuration.${selection.id}.tools`,
          code: "tool_definition_changed",
          message: `The definition of tool "${tool}" of integration ${selection.id} changed since it was approved: it must be approved again before it can be selected`,
        });
      } else if (allowed && !allowed.has(tool)) {
        errors.push({
          field: `integrations_configuration.${selection.id}.tools`,
          code: "unknown_tool",
          message: unknownToolMessage(tool, selection.id, allowed),
        });
      }
    }
  }

  for (const scope of selection.scopes ?? []) {
    if (scopeTokenSchema.safeParse(scope).success) continue;
    errors.push({
      field: `integrations_configuration.${selection.id}.scopes`,
      code: "invalid_format",
      message: `Scope ${JSON.stringify(scope)} is not one OAuth scope token (RFC 6749 §3.3): no space, quote or backslash`,
    });
  }

  if (selection.scopes && selection.scopes.length > 0) {
    const catalog = getAvailableScopes(integrationManifest);
    if (catalog.length > 0) {
      const catalogSet = new Set(catalog);
      for (const scope of selection.scopes) {
        if (!catalogSet.has(scope)) {
          errors.push({
            field: `integrations_configuration.${selection.id}.scopes`,
            code: "scope_not_in_catalog",
            message: `Scope "${scope}" is not declared in scope_catalog of integration ${selection.id}`,
          });
        }
      }
    }
  }

  return errors;
}

// ────────────────────────────────────────────────────────────────────
// Flat connection model — PURE RUNTIME types (camelCase, NOT manifest
// fields). Consumed by the integration connection resolver
// (apps/api/src/services/integration-connection-resolver.ts). These describe
// resolver output, not the AFPS manifest, so they stay idiomatic TS.
// ────────────────────────────────────────────────────────────────────

/** Cap on the connections one declared integration binds in a run, enforced at every write. */
export const MAX_CONNECTIONS_PER_INTEGRATION = 20;

/** `account_id` of an identity-less connection (`extractIdentity` found no claim). */
export const PLACEHOLDER_ACCOUNT_ID = "default";

export function displayAccountId(accountId: string | null | undefined): string | null {
  return accountId && accountId !== PLACEHOLDER_ACCOUNT_ID ? accountId : null;
}

/**
 * Per-integration connection picks on `runs.connection_overrides` and
 * `package_schedules.connection_overrides` — the resolver's launch-override layer.
 * Shape: `{ "@scope/integration": ["<connection_id>", ...] }`.
 */
export type ConnectionOverrides = Record<string, string[]>;

/** The cascade layers, in precedence order — the runtime tuple the wire enums derive from. */
export const CONNECTION_RESOLUTION_SOURCES = [
  "admin_pin",
  "org_default_enforced",
  "run_override",
  "schedule_override",
  "member_pin",
  "org_default",
  "fallback_auto",
] as const;

/** The cascade layer that bound a set — drives the audit + UI badge. */
export type ConnectionResolutionSource = (typeof CONNECTION_RESOLUTION_SOURCES)[number];

/** Where a governance row in force (an admin pin, a default) is stored: the space's own, or the organization's. */
export const GOVERNANCE_LEVELS = ["space", "organization"] as const;

export type GovernanceLevel = (typeof GOVERNANCE_LEVELS)[number];

/** How to resolve insufficient scopes or replace a connection with no comparable account identity. */
export const INSUFFICIENT_SCOPES_REMEDIES = [
  "new_connection",
  "upgrade_or_new",
  "rebind_by_admin",
  "rebind_by_schedule_owner",
] as const;

export type InsufficientScopesRemedy = (typeof INSUFFICIENT_SCOPES_REMEDIES)[number];

/** A connection's granted scopes against an agent's selection, least privilege first. */
export const CONNECTION_SCOPE_FITS = ["exact", "unjudged", "broader", "missing"] as const;

export type ConnectionScopeFit = (typeof CONNECTION_SCOPE_FITS)[number];

/** Per-integration resolution result. */
export interface ResolvedConnection {
  connectionId: string;
  source: ConnectionResolutionSource;
  /**
   * The level of the governance row that named the connection, on `admin_pin`, `org_default` and
   * `org_default_enforced`; absent on the other sources and on snapshots that predate it.
   */
  level?: GovernanceLevel;
  /**
   * Connection label + account identifier, denormalized at run kickoff so the
   * run's "connexions utilisées" panel survives the connection being renamed
   * or deleted (same rationale as `runs.agent_scope`/`agent_name`).
   */
  label: string;
  accountId: string;
}

/**
 * Snapshot of the resolver output for one run. Persisted on
 * `runs.resolved_connections`. Shape: `{ "@scope/integration": ResolvedConnection[] }`.
 * No key: nothing to start (inert); `[]`: started without it (no connection bound, or off in the space).
 */
export type ResolvedConnectionMap = Record<string, ResolvedConnection[]>;

/**
 * Parsed wherever `runs.resolved_connections` is read back: a jsonb `$type` is only
 * an assertion, so a drifted row fails here, loudly, not in a caller.
 */
export const resolvedConnectionMapSchema: z.ZodType<ResolvedConnectionMap> = z.record(
  z.string(),
  z.array(
    z.object({
      connectionId: z.string(),
      source: z.enum(CONNECTION_RESOLUTION_SOURCES),
      level: z.enum(GOVERNANCE_LEVELS).optional(),
      label: z.string(),
      accountId: z.string(),
    }),
  ),
);

/** The error codes the resolver emits per integration — the runtime tuple the wire enums derive from. */
export const CONNECTION_RESOLUTION_ERROR_CODES = [
  "not_connected",
  "needs_reconnection",
  "pinned_connection_unavailable",
  "override_connection_unavailable",
  "override_outranked",
  "connection_set_too_large",
  "must_choose_connection",
  "insufficient_scopes",
  "excess_scopes",
  "auth_key_mismatch",
  "auth_serves_no_selected_tool",
  "auth_key_serves_no_selected_tool",
  "auth_key_on_unauthenticated_integration",
  "required_integration_unbound",
  "integration_not_active",
  "integration_transport_unsupported",
] as const;

/** Error codes the resolver emits per integration. */
export type ConnectionResolutionErrorCode = (typeof CONNECTION_RESOLUTION_ERROR_CODES)[number];

export const INTEGRATION_MANIFEST_FAILURE_CODES = [
  "integration_not_found",
  "integration_wrong_type",
  "integration_invalid_manifest",
] as const;

/** Every code an `errors[]` item of a `409 missing_integration_connection` carries. */
export const MISSING_INTEGRATION_CONNECTION_CODES = [
  ...CONNECTION_RESOLUTION_ERROR_CODES,
  ...INTEGRATION_MANIFEST_FAILURE_CODES,
  "remote_binds_one_connection",
] as const;

export type MissingIntegrationConnectionCode =
  (typeof MISSING_INTEGRATION_CONNECTION_CODES)[number];

/** Every code an `errors[]` item of the connection-readiness read carries. */
export const READINESS_ERROR_CODES = [
  ...CONNECTION_RESOLUTION_ERROR_CODES,
  "agent_not_active",
  "sandbox_backend_missing",
] as const;

export type ReadinessErrorCode = (typeof READINESS_ERROR_CODES)[number];

/**
 * What a launch override key is refused over at the write: a 400 item on
 * `connection_overrides.<id>` or `dependency_overrides.<id>`.
 */
export const OVERRIDE_REFUSAL_CODES = [
  "undeclared_connection_override",
  "undeclared_dependency_override",
] as const;

export type OverrideRefusalCode = (typeof OVERRIDE_REFUSAL_CODES)[number];

/**
 * One connection carried by `must_choose_connection`.
 *
 * Carries what it takes to TELL the candidates apart, not just to name them.
 * An id alone is opaque: a model reading the 409 has to fetch the connection
 * list to learn which uuid is the account the user named before it can retry,
 * and a human reading a log learns nothing at all. The resolver already holds
 * the rows, so denormalizing the distinguishing fields costs no query.
 *
 * `label` is user-given; `accountId` is the connect flow's own discriminator
 * and is always set, so the pair always identifies the account.
 */
export interface ConnectionCandidate {
  id: string;
  /** User-given name, minted at creation. */
  label: string;
  /** The auth's account discriminator (`sub` claim, email, host…). */
  accountId: string;
  /** True when the row is the calling actor's own, false when inherited via org sharing. */
  ownedByActor: boolean;
  /** The row's credentials died: pickable, but a run needs it reconnected. */
  needsReconnection: boolean;
  scopesGranted: string[];
  /** Scopes the agent's selection requires that the row lacks. */
  missingScopes: string[];
  /** Scopes it grants beyond the agent's selection; empty on a row missing some, or unjudged. */
  extraScopes: string[];
  /** The integration refuses broader connections and this row is one: a run binding it fails. */
  refusedBroader: boolean;
}

/** One unresolved integration plus structured detail. */
export interface ConnectionResolutionError {
  /** The binding to change when an in-place renewal cannot identify the existing account. */
  remedy?: InsufficientScopesRemedy;
  integrationId: string;
  code: ConnectionResolutionErrorCode;
  /** Pickable on `must_choose_connection`. */
  candidateConnections?: ConnectionCandidate[];
  /**
   * The connection the error is bound to:
   *   - `insufficient_scopes` → the under-scoped connection (target of an upgrade, if chosen).
   *   - `excess_scopes` → the over-scoped connection, to take out of the binding.
   *   - `needs_reconnection` → the dead connection (target of OAuth reconnect).
   *   - `auth_serves_no_selected_tool` → the member to take out of the set.
   * Threaded into the OAuth re-kickoff `state` so the callback UPDATEs the
   * existing row instead of INSERTing a duplicate (integration-connections.ts
   * "explicit connectionId = update; no id = insert").
   */
  connectionId?: string;
  /** Scopes the agent needs that the connection lacks (insufficient_scopes). */
  missingScopes?: string[];
  /** Scopes the connection grants that the agent does not ask for (excess_scopes). */
  extraScopes?: string[];
  /**
   * The FULL set of oauth scopes the run's selected tools require on
   * {@link authKey} — not the diff. `insufficient_scopes` also carries
   * {@link missingScopes} (required minus granted), `excess_scopes` {@link extraScopes}; `not_connected` ends at a
   * consent that has to stand on its own, so the full set is the only thing it
   * can be built from. Never on `needs_reconnection`: a reconnect re-consents
   * what the row holds plus the auth's `required_scopes`, adding no agent's scopes. The caller
   * forwards it as the connect kickoff's `scopes` body field, which unions it with the
   * auth's `required_scopes` and anything already granted. Empty when the agent's
   * selection requires no scopes: forwarded as such, it keeps the consent to the
   * auth's `required_scopes`. Omitted when the auth is not `oauth2` or when no
   * auth key could be determined.
   */
  requiredScopes?: string[];
  /**
   * The integration manifest auth the connect flow must target
   * (`/auths/{authKey}/connect/...`), for the {@link CONNECT_FLOW_CODES}. On `not_connected`:
   * the dep's `auth_key`, else the single serving `oauth2` auth; omitted when ambiguous.
   */
  authKey?: string;
  /**
   * The layer that named the failing row (or set), on every layer-bound code — the adding layer on
   * `override_outranked` and `connection_set_too_large` — and the layer that chose `[]`
   * on an `integration_unbound` warning; absent when no layer bound anything (`not_connected`,
   * `must_choose_connection`, `auth_key_mismatch`, `auth_key_serves_no_selected_tool`,
   * `auth_key_on_unauthenticated_integration`).
   */
  source?: ConnectionResolutionSource;
  /** The whole set that failed to bind, in its order: under governance, the floor then its additions. */
  boundConnectionIds?: string[];
  /**
   * True when the resolved connection belongs to the current actor. Carried on
   * the connection-bound codes — `insufficient_scopes`, `excess_scopes` and `needs_reconnection` —
   * because re-consenting THAT row (a reconnect, or a chosen upgrade) is its owner's to do.
   */
  ownedByActor?: boolean;
  /**
   * AFPS §4.1 — the agent dep's `auth_key`, on `auth_key_mismatch`, on
   * `auth_key_serves_no_selected_tool` (an auth exposing none of the selected tools) and on
   * `auth_key_on_unauthenticated_integration` (an integration declaring no auth, AFPS §4.4): on
   * both, the agent's configuration must change, no connection clears it.
   */
  requiredAuthKey?: string;
  /**
   * The `auth_key` values present on the actor's candidate connections
   * for this integration when `code === "auth_key_mismatch"`. Empty when
   * the actor has no connections at all on this integration.
   */
  availableAuthKeys?: string[];
  message: string;
}

/**
 * The warning codes the resolver emits per integration. Severity is the array (`errors` /
 * `warnings`), never the code. Two have no error twin: `integration_unbound` (a layer chose `[]`)
 * and `integration_served_without_connection` (an optional connection with nothing in reach).
 */
export const CONNECTION_RESOLUTION_WARNING_CODES = [
  "not_connected",
  "must_choose_connection",
  "auth_key_mismatch",
  "integration_not_active",
  "integration_transport_unsupported",
  "integration_unbound",
  "integration_served_without_connection",
] as const satisfies readonly (
  ConnectionResolutionErrorCode | "integration_unbound" | "integration_served_without_connection"
)[];

export type ConnectionResolutionWarningCode = (typeof CONNECTION_RESOLUTION_WARNING_CODES)[number];

/**
 * The launch warning codes about the run itself rather than an integration's connections, in the
 * same `warnings[]`. `skill_scripts_need_sandbox` (`field: skills.<id>`): a skill of the agent
 * ships scripts and no declared integration gives the run a workspace ({@link providesWorkspace})
 * to execute them in. `skills_fill_context` (`field: skills`): the skills loaded whole in the
 * system prompt take more than a quarter of the model's context window. `timeout_capped`
 * (`field: timeout`): the agent's timeout exceeds the deployment's ceiling, which the run gets.
 */
export const RUN_LAUNCH_WARNING_CODES = [
  "skill_scripts_need_sandbox",
  "skills_fill_context",
  "timeout_capped",
] as const;

export type RunLaunchWarningCode = (typeof RUN_LAUNCH_WARNING_CODES)[number];

/** An integration a run starts without, or serves without a credential. */
export interface ConnectionResolutionWarning extends Pick<
  ConnectionResolutionError,
  | "integrationId"
  | "authKey"
  | "requiredScopes"
  | "requiredAuthKey"
  | "availableAuthKeys"
  | "candidateConnections"
  | "source"
  | "message"
> {
  code: ConnectionResolutionWarningCode;
}

/**
 * Why a run started without an integration (`runs.integrations_unbound`). No candidate
 * connections or auth detail: the run is readable by more members than its launcher.
 */
export interface RunIntegrationUnbound {
  integrationId: string;
  code: ConnectionResolutionWarningCode;
  /** The layer that chose `[]`, on `integration_unbound` only. */
  source?: ConnectionResolutionSource;
}

export const runIntegrationsUnboundSchema: z.ZodType<RunIntegrationUnbound[]> = z.array(
  z.object({
    integrationId: z.string(),
    code: z.enum(CONNECTION_RESOLUTION_WARNING_CODES),
    source: z.enum(CONNECTION_RESOLUTION_SOURCES).optional(),
  }),
);

/** The resolution codes a connect flow can clear, so the ones carrying the `auth_key` relay. */
export const CONNECT_FLOW_CODES = [
  "not_connected",
  "auth_key_mismatch",
  "needs_reconnection",
  "insufficient_scopes",
  "excess_scopes",
] as const satisfies readonly ConnectionResolutionErrorCode[];

/** Full resolver output. */
export interface ConnectionResolutionResult {
  resolved: ResolvedConnectionMap;
  errors: ConnectionResolutionError[];
  warnings: ConnectionResolutionWarning[];
  /** The optional connections served without a credential: their `not_connected` items. */
  servedWithoutConnection: ConnectionResolutionError[];
}
