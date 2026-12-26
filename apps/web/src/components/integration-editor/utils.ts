// SPDX-License-Identifier: Apache-2.0

/**
 * Read/write helpers for the structured editor sections, over the raw AFPS manifest (wire shape).
 * Writers MERGE form-owned fields onto the existing raw sub-objects so fields the forms don't
 * surface (`connect`, `identity_claims`, `_meta`, `delivery.env`/`files`, …) survive an edit, and
 * return NEW objects so dirty detection (JSON.stringify) stays correct.
 */

import {
  API_META_KEY,
  AUTH_TYPE_HTTP_PLACEMENTS,
  acquiresByConnectLogin,
} from "@appstrate/core/integration";
import { parseUrlTemplate } from "@appstrate/afps-shared/connection-variables";
import type { HttpDeliveryPlacement } from "@appstrate/afps-shared/delivery-http";

type Rec = Record<string, unknown>;

function asRec(v: unknown): Rec {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {};
}

function asStringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

// ─── Source ─────────────────────────────────────────────────

export type SourceKind = "remote" | "local" | "none";

/** AFPS `source.server.type`: how the integration's own MCP server is started. */
export const LOCAL_SERVER_TYPES = ["node", "python", "binary", "uv"] as const;

export interface SourceState {
  kind: SourceKind;
  remoteUrl: string;
  /**
   * The local run declaration (`source.server`); `mcp_config.env` and `tools` are not surfaced here,
   * only preserved. `serverType` is the stored string as is, a value this form does not list
   * included: it is rewritten only when the user picks another.
   */
  serverType: string;
  entryPoint: string;
  command: string;
  args: string[];
}

export function getSource(manifest: Rec): SourceState {
  const source = asRec(manifest.source);
  const kind = (source.kind as SourceKind) ?? "remote";
  const remote = asRec(source.remote);
  const server = asRec(source.server);
  const config = asRec(server.mcp_config);
  return {
    kind: kind === "local" || kind === "none" ? kind : "remote",
    remoteUrl: typeof remote.url === "string" ? remote.url : "",
    // A server not declared yet starts as node; a declared type is never second-guessed.
    serverType: typeof server.type === "string" ? server.type : "node",
    entryPoint: typeof server.entry_point === "string" ? server.entry_point : "",
    command: typeof config.command === "string" ? config.command : "",
    args: asStringArray(config.args),
  };
}

/** Whether `entryPoint` names a file the package does not hold (`./` prefix and leading `/` ignored); a blank one is not judged. */
export function entryPointMissing(entryPoint: string, files: readonly string[]): boolean {
  const path = entryPoint
    .trim()
    .replace(/^(\.\/)+/, "")
    .replace(/^\/+/, "");
  return path !== "" && !files.includes(path);
}

/** Whether `url` is an absolute URL or an AFPS §7.12 URL template. */
export function isRemoteSourceUrl(url: string): boolean {
  // `URL.canParse` takes `https://api.{$variable.x}.com` as a literal host.
  return url.includes("{$") ? parseUrlTemplate(url) !== null : URL.canParse(url);
}

/** The allowlist a remote source gives an auth: `<origin>/**`, a template keeping its variable. */
function sourceHostAllowlist(url: string): string[] {
  if (url.includes("{$")) {
    const parsed = parseUrlTemplate(url);
    if (!parsed) return [];
    const head = `{$variable.${parsed.name}}`;
    return [parsed.form === "url" ? `${head}/**` : `https://${head}${parsed.domain}/**`];
  }
  try {
    const { protocol, hostname, origin } = new URL(url);
    return (protocol === "https:" || protocol === "http:") && hostname ? [`${origin}/**`] : [];
  } catch {
    return [];
  }
}

export function setSource(manifest: Rec, s: SourceState): Rec {
  // Merge so a kind switch keeps sibling keys (`_meta`, headers, …); only the stale variant block goes.
  const base = asRec(manifest.source);
  const source: Rec = { ...base, kind: s.kind };
  if (s.kind === "remote") {
    source.remote = { ...asRec(base.remote), url: s.remoteUrl, transport: "streamable-http" };
    delete source.server;
  } else if (s.kind === "local") {
    // Merge onto the stored declaration: `mcp_config.env`, `platform_overrides`, `tools` and any
    // key the form does not own survive an edit of the fields it does.
    const server = asRec(base.server);
    const config = { ...asRec(server.mcp_config) };
    delete config.args;
    source.server = {
      ...server,
      type: s.serverType,
      entry_point: s.entryPoint,
      mcp_config: { ...config, command: s.command, ...(s.args.length > 0 ? { args: s.args } : {}) },
    };
    delete source.remote;
  } else {
    delete source.remote;
    delete source.server;
  }
  if (s.kind !== "remote" || manifest.auths === undefined) return { ...manifest, source };

  // An auth whose allowlist is the previous URL's host follows the new one.
  const before = sourceHostAllowlist(getSource(manifest).remoteUrl);
  const after = sourceHostAllowlist(s.remoteUrl);
  const auths = Object.fromEntries(
    Object.entries(asRec(manifest.auths)).map(([key, raw]) => {
      const auth = asRec(raw);
      const tracks =
        auth.allow_all_uris !== true &&
        asStringArray(auth.authorized_uris).join("\n") === before.join("\n");
      return [key, tracks ? { ...auth, authorized_uris: after } : raw];
    }),
  );
  return { ...manifest, source, auths };
}

// ─── Auths ──────────────────────────────────────────────────

export type AuthType = (typeof AUTH_TYPES)[number];

export interface ScopeCatalogEntry {
  value: string;
  label?: string;
  description?: string;
}

export interface AuthState {
  key: string;
  type: AuthType;
  authorizedUris: string[];
  allowAllUris: boolean;
  /** `delivery.http.in` as stored, one the platform refuses included: only the user changes it. */
  deliveryPlacement: string;
  /** The header's name, or the query parameter's. */
  deliveryName: string;
  deliveryPrefix: string;
  deliveryValue: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  requiredScopes: string[];
  scopeCatalog: ScopeCatalogEntry[];
  /** api_key / basic / custom: credential field names (required string props). */
  credentialFields: string[];
  /** `_meta["dev.appstrate/api"].auths[key]` present: exposes the api_call tool. Orthogonal to source.kind. */
  apiCallEnabled: boolean;
  /**
   * The raw auth and its api_call entry as read, empty for one added in the editor. Writes merge
   * onto them, so that what the form does not show survives a new key or type.
   */
  stored: Rec;
  storedApiCall: Rec;
}

/** Every AFPS §7.2 auth type. A type missing here is read back as `api_key` and rewritten as one. */
export const AUTH_TYPES = ["api_key", "oauth2", "basic", "custom", "mtls"] as const;

function readAuth(key: string, raw: Rec, apiCalls: Rec): AuthState {
  const type = AUTH_TYPES.includes(raw.type as AuthType) ? (raw.type as AuthType) : "api_key";
  const delivery = asRec(raw.delivery);
  const http = asRec(delivery.http);
  const credentials = asRec(raw.credentials);
  const credSchema = asRec(credentials.schema);
  const credProps = asRec(credSchema.properties);
  const scopeCatalogRaw = Array.isArray(raw.scope_catalog) ? raw.scope_catalog : [];
  return {
    key,
    type,
    authorizedUris: asStringArray(raw.authorized_uris),
    allowAllUris: raw.allow_all_uris === true,
    deliveryPlacement: typeof http.in === "string" ? http.in : "header",
    deliveryName: typeof http.name === "string" ? http.name : "",
    deliveryPrefix: typeof http.prefix === "string" ? http.prefix : "",
    deliveryValue: typeof http.value === "string" ? http.value : "",
    authorizationEndpoint:
      typeof raw.authorization_endpoint === "string" ? raw.authorization_endpoint : "",
    tokenEndpoint: typeof raw.token_endpoint === "string" ? raw.token_endpoint : "",
    requiredScopes: asStringArray(raw.required_scopes),
    scopeCatalog: scopeCatalogRaw.map((e) => {
      const entry = asRec(e);
      return {
        value: typeof entry.value === "string" ? entry.value : "",
        label: typeof entry.label === "string" ? entry.label : undefined,
        description: typeof entry.description === "string" ? entry.description : undefined,
      };
    }),
    credentialFields: Object.keys(credProps),
    apiCallEnabled: Object.keys(apiCalls).includes(key),
    stored: raw,
    storedApiCall: asRec(apiCalls[key]),
  };
}

export function getAuths(manifest: Rec): AuthState[] {
  const auths = asRec(manifest.auths);
  // Each entry opts the auth of that key into api_call.
  const apiCalls = asRec(asRec(asRec(manifest._meta)[API_META_KEY]).auths);
  return Object.entries(auths).map(([key, raw]) => readAuth(key, asRec(raw), apiCalls));
}

/** Merges onto the base entry by `value` to keep `implies` and other per-entry fields. */
function mergeScopeCatalog(baseRaw: unknown, entries: ScopeCatalogEntry[]): Rec[] {
  const baseArr = Array.isArray(baseRaw) ? baseRaw : [];
  const byValue = new Map<string, Rec>();
  for (const e of baseArr) {
    const r = asRec(e);
    if (typeof r.value === "string") byValue.set(r.value, r);
  }
  return entries.map((e) => {
    const out: Rec = { ...(byValue.get(e.value) ?? {}), value: e.value };
    if (e.label) out.label = e.label;
    else delete out.label;
    if (e.description) out.description = e.description;
    else delete out.description;
    return out;
  });
}

/**
 * Rebuilds credentials.schema from the field names. A surviving field keeps its definition and its
 * place in `required`, or out of it; a new one is a required string.
 */
function mergeCredentials(baseRaw: unknown, fields: string[]): Rec {
  const base = asRec(baseRaw);
  const baseSchema = asRec(base.schema);
  const baseProps = asRec(baseSchema.properties);
  const properties: Rec = {};
  for (const f of fields) properties[f] = baseProps[f] ?? { type: "string" };
  const required = [
    ...asStringArray(baseSchema.required).filter((f) => fields.includes(f)),
    ...fields.filter((f) => !(f in baseProps)),
  ];
  return { ...base, schema: { ...baseSchema, type: "object", required, properties } };
}

/** `a` with these credential fields. A removed one is forgotten: added again, it is a new one. */
export function changeCredentialFields(a: AuthState, credentialFields: string[]): AuthState {
  const credentials = mergeCredentials(a.stored.credentials, credentialFields);
  return { ...a, credentialFields, stored: { ...a.stored, credentials } };
}

/** Patches form-owned fields onto the EXISTING raw auth: unsurfaced ones (`connect`, `identity_claims`, `resource`, …) must survive. */
function patchAuth(base: Rec, a: AuthState): Rec {
  const out: Rec = { ...base, type: a.type };

  // Mutually exclusive.
  if (a.allowAllUris) {
    out.allow_all_uris = true;
    delete out.authorized_uris;
  } else {
    out.authorized_uris = a.authorizedUris;
    delete out.allow_all_uris;
  }

  // Preserve sibling delivery.env / delivery.files.
  const delivery = asRec(base.delivery);
  if (a.deliveryName.trim()) {
    const http: Rec = { ...asRec(delivery.http), in: a.deliveryPlacement, name: a.deliveryName };
    if (a.deliveryPrefix) http.prefix = a.deliveryPrefix;
    else delete http.prefix;
    if (a.deliveryValue) http.value = a.deliveryValue;
    else delete http.value;
    out.delivery = { ...delivery, http };
  } else {
    const { http: _dropped, ...rest } = delivery;
    if (Object.keys(rest).length > 0) out.delivery = rest;
    else delete out.delivery;
  }

  if (a.type === "oauth2") {
    if (a.authorizationEndpoint) out.authorization_endpoint = a.authorizationEndpoint;
    else delete out.authorization_endpoint;
    if (a.tokenEndpoint) out.token_endpoint = a.tokenEndpoint;
    else delete out.token_endpoint;
    if (a.requiredScopes.length > 0) out.required_scopes = a.requiredScopes;
    else delete out.required_scopes;
    if (a.scopeCatalog.length > 0)
      out.scope_catalog = mergeScopeCatalog(base.scope_catalog, a.scopeCatalog);
    else delete out.scope_catalog;
    // A `connect.login` grant (AFPS §7.7) is rendered from `credentials.schema`, which the form does
    // not surface on oauth2: it survives untouched, like the `connect` block.
    if (!acquiresByConnectLogin(out)) delete out.credentials;
  } else {
    if (a.credentialFields.length > 0)
      out.credentials = mergeCredentials(base.credentials, a.credentialFields);
    else delete out.credentials;
    delete out.authorization_endpoint;
    delete out.token_endpoint;
    delete out.required_scopes;
    delete out.scope_catalog;
  }

  return out;
}

/**
 * Reconciles `_meta["dev.appstrate/api"].auths` with the `apiCallEnabled` flags (renames/removals
 * prune dangling entries; `upload_protocols`, written in `manifest.json` only, is kept).
 * Drops `_meta` when nothing opts in.
 */
function setApiMeta(manifest: Rec, list: AuthState[]): Rec {
  const meta = asRec(manifest._meta);
  const api = asRec(meta[API_META_KEY]);
  const enabled = list.filter((a) => a.key.trim() && a.apiCallEnabled);

  if (enabled.length === 0) {
    const { [API_META_KEY]: _dropped, ...restMeta } = meta;
    const next = { ...manifest };
    if (Object.keys(restMeta).length > 0) next._meta = restMeta;
    else delete next._meta;
    return next;
  }

  const metaAuths: Rec = {};
  for (const a of enabled) metaAuths[a.key] = a.storedApiCall;
  return { ...manifest, _meta: { ...meta, [API_META_KEY]: { ...api, auths: metaAuths } } };
}

export function setAuths(manifest: Rec, list: AuthState[]): Rec {
  const auths: Rec = {};
  for (const a of list) {
    if (!a.key.trim()) continue;
    auths[a.key] = patchAuth(a.stored, a);
  }
  // AFPS §7.2: no auth is spelled by leaving `auths` out, never as an empty map.
  if (Object.keys(auths).length === 0) {
    const { auths: _removed, ...rest } = manifest;
    return setApiMeta(rest, list);
  }
  return setApiMeta({ ...manifest, auths }, list);
}

/** The name and prefix a placement starts from. */
const DELIVERY_START: Record<
  HttpDeliveryPlacement,
  Pick<AuthState, "deliveryName" | "deliveryPrefix">
> = {
  header: { deliveryName: "Authorization", deliveryPrefix: "Bearer " },
  query: { deliveryName: "api_key", deliveryPrefix: "" },
};

/** `a` delivered in `placement`; a name and prefix left as they started follow it. */
export function placeDelivery(a: AuthState, placement: HttpDeliveryPlacement): AuthState {
  const start = Object.entries(DELIVERY_START).find(([from]) => from === a.deliveryPlacement)?.[1];
  const untouched =
    start?.deliveryName === a.deliveryName && start.deliveryPrefix === a.deliveryPrefix;
  return { ...a, deliveryPlacement: placement, ...(untouched ? DELIVERY_START[placement] : {}) };
}

/** `a` as a `type` auth; a placement that type does not allow restarts from the header. */
export function changeAuthType(a: AuthState, type: AuthType): AuthState {
  const allowed = AUTH_TYPE_HTTP_PLACEMENTS[type].some((p) => p === a.deliveryPlacement);
  const start = { deliveryPlacement: "header", ...DELIVERY_START.header };
  const next = { ...a, ...(allowed ? {} : start), type };
  // AFPS §7.2 + §7.6: `mtls` cannot ride `delivery.http`.
  return type === "mtls" ? { ...next, deliveryName: "" } : next;
}

export function emptyAuth(key: string): AuthState {
  return {
    key,
    type: "api_key",
    authorizedUris: [],
    allowAllUris: false,
    deliveryPlacement: "header",
    ...DELIVERY_START.header,
    deliveryValue: "{$credential.api_key}",
    authorizationEndpoint: "",
    tokenEndpoint: "",
    requiredScopes: [],
    scopeCatalog: [],
    credentialFields: ["api_key"],
    apiCallEnabled: false,
    stored: {},
    storedApiCall: {},
  };
}

// ─── Tools policy ───────────────────────────────────────────

export interface ToolPolicyState {
  name: string;
  /** Per-auth scopes the tool requires: `{ <auth_key>: scopes[] }`. */
  requiredScopes: Record<string, string[]>;
}

export function getToolsPolicy(manifest: Rec): ToolPolicyState[] {
  const tp = asRec(manifest.tools_policy);
  return Object.entries(tp).map(([name, raw]) => {
    const entry = asRec(raw);
    const rawScopes = asRec(entry.required_scopes);
    const requiredScopes: Record<string, string[]> = {};
    for (const [authKey, scopes] of Object.entries(rawScopes)) {
      requiredScopes[authKey] = asStringArray(scopes);
    }
    return { name, requiredScopes };
  });
}

export function setToolsPolicy(manifest: Rec, list: ToolPolicyState[]): Rec {
  const next = { ...manifest };
  if (list.length === 0) {
    delete next.tools_policy;
    return next;
  }
  const existing = asRec(manifest.tools_policy);
  const tp: Rec = {};
  for (const t of list) {
    if (!t.name.trim()) continue;
    const entry: Rec = { ...asRec(existing[t.name]) };
    const scopes: Rec = {};
    for (const [authKey, list] of Object.entries(t.requiredScopes)) {
      if (list.length > 0) scopes[authKey] = list;
    }
    if (Object.keys(scopes).length > 0) entry.required_scopes = scopes;
    else delete entry.required_scopes;
    tp[t.name] = entry;
  }
  next.tools_policy = tp;
  return next;
}
