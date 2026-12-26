// Copyright 2025-2026 Appstrate
// SPDX-License-Identifier: Apache-2.0

/**
 * AFPS `delivery.http` block → resolver-config projection — the SINGLE
 * source of truth, used by both `@appstrate/connect`'s `afps-delivery.ts`
 * and `@appstrate/afps-runtime`'s `resolvers/integration-api-call.ts`.
 *
 * The AFPS `auths.{key}.delivery.http` block (snake_case) is:
 *
 *   { in: "header" | "query", name }    placement + header or parameter name
 *   { prefix }                          value prefix, e.g. "Bearer "
 *   { value: "{$credential.<field>}" }  value template
 *   { value: "<template>", encoding }   base64-encoded template
 *   { allow_server_override }           strip caller override when false
 *
 * The value is a TEMPLATE referencing credential fields via the
 * `{$credential.<field>}` syntax. This module is a pure shape projection: it
 * maps the AFPS snake_case block onto the resolver `HttpDeliveryConfig` shape,
 * carrying the template verbatim (`./credential-template` renders it). The per-auth-type
 * default table is below; the rendering and the base64 encoding live in the resolver engine
 * (`@appstrate/afps-runtime/resolvers:resolveHttpDelivery`) — they are NOT
 * re-implemented here.
 */

/** Where the proxy writes a credential on the request. */
export type HttpDeliveryPlacement = "header" | "query";

/**
 * Resolver config consumed by `resolveHttpDelivery`
 * (`@appstrate/afps-runtime/resolvers`). This zero-internal-dependency package is the single
 * source of truth for the shape; afps-runtime re-exports it.
 */
export interface HttpDeliveryConfig {
  in?: HttpDeliveryPlacement;
  name?: string;
  prefix?: string;
  /** A `{$credential.<field>}` template, base64-encoded after rendering when asked. */
  valueFrom?: { template: string; encoding?: "base64" };
  allowServerOverride?: boolean;
}

/**
 * Subset of the AFPS `auths.{key}.delivery.http` block (snake_case). `value`
 * is a template; `{$credential.<field>}` references resolve against the auth's
 * credential bag.
 */
export interface AfpsHttpDelivery {
  /** Where the credential goes. */
  in?: HttpDeliveryPlacement;
  /** Header or query parameter name. */
  name?: string;
  /** Value prefix, e.g. `"Bearer "`. */
  prefix?: string;
  /** Value template with `{$credential.<field>}` refs. */
  value?: string;
  /** Optional post-render encoding — base64 of the rendered value. */
  encoding?: "base64";
  /** Mirrors manifest; default `false` → proxy strips caller overrides. */
  allow_server_override?: boolean;
}

/**
 * Project an AFPS `delivery.http` block (snake_case) onto the resolver's
 * {@link HttpDeliveryConfig}. Returns `undefined` when no `delivery.http` block
 * is declared, so the resolver applies its own per-auth-type defaults.
 */
export function projectHttpDeliveryConfig(
  http: AfpsHttpDelivery | undefined,
): HttpDeliveryConfig | undefined {
  if (!http) return undefined;
  const cfg: HttpDeliveryConfig = {};
  if (http.in !== undefined) cfg.in = http.in;
  if (typeof http.name === "string") cfg.name = http.name;
  if (typeof http.prefix === "string") cfg.prefix = http.prefix;
  if (typeof http.allow_server_override === "boolean") {
    cfg.allowServerOverride = http.allow_server_override;
  }
  if (typeof http.value === "string") {
    cfg.valueFrom =
      http.encoding === "base64"
        ? { template: http.value, encoding: "base64" }
        : { template: http.value };
  }
  return cfg;
}

/**
 * Auth-type defaults for `delivery.http` (AFPS §4.1.4), in manifest form. Their `name` and `prefix`
 * are a header's: a query delivery takes only the value template from them.
 */
export const AUTH_TYPE_HTTP_DEFAULTS: Readonly<
  Record<string, Required<Pick<HttpDeliveryConfig, "in" | "name" | "prefix">> & HttpDeliveryConfig>
> = {
  oauth2: {
    in: "header",
    name: "Authorization",
    prefix: "Bearer ",
    valueFrom: { template: "{$credential.access_token}" },
  },
  api_key: {
    in: "header",
    name: "X-Api-Key",
    prefix: "",
    valueFrom: { template: "{$credential.api_key}" },
  },
  basic: {
    in: "header",
    name: "Authorization",
    prefix: "Basic ",
    valueFrom: { template: "{$credential.username}:{$credential.password}", encoding: "base64" },
  },
};

/**
 * Where an auth's HTTP delivery writes the credential: an explicit `delivery.http.name`, else its
 * type's default header. Null when it names nowhere.
 */
export function httpDeliveryTarget(
  authType: string,
  http: HttpDeliveryConfig | undefined,
): Required<Pick<HttpDeliveryConfig, "in" | "name" | "prefix">> | null {
  const placement = http?.in ?? "header";
  const defaults = placement === "header" ? AUTH_TYPE_HTTP_DEFAULTS[authType] : undefined;
  const name = http?.name ?? defaults?.name ?? "";
  if (!name) return null;
  return { in: placement, name, prefix: http?.prefix ?? defaults?.prefix ?? "" };
}

/** Whether the proxy itself adds a credential to the requests of an auth. */
export function injectsHttpCredential(
  authType: string,
  http: AfpsHttpDelivery | undefined,
): boolean {
  return httpDeliveryTarget(authType, projectHttpDeliveryConfig(http)) !== null;
}

/**
 * Header names whose value is an RFC 9110 `credentials` production — an auth
 * scheme token, one SP, then the credentials. Only in these positions is a
 * bare token prefix a defect; anywhere else (`Cookie: session=`) it is an
 * ordinary literal.
 */
const AUTH_SCHEME_HEADERS = new Set(["authorization", "proxy-authorization"]);

/** RFC 9110 `token` grammar — matches a prefix that is nothing but a scheme. */
const BARE_AUTH_SCHEME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * True when `prefix` is nothing but an auth-scheme token AND `headerName` is a
 * position whose value is an RFC 9110 `credentials` production.
 *
 * `prefix` is a LITERAL prepended to the rendered credential (AFPS §7.6), so a
 * bare `"Bearer"` renders `Authorization: BearerTOKEN` — a malformed credential
 * every upstream answers with a 401 that names nothing. The injector
 * (`@appstrate/afps-runtime`'s `planHttpDeliveryInjection`) concatenates
 * verbatim and repairs nothing, so every path that accepts an author-written
 * prefix must refuse the bare form up front instead. This is the one grammar
 * those gates share: the integration manifest validator
 * (`@appstrate/core/integration`, install time) and the portable runtime's
 * local creds file (`resolvers/integration-api-call.ts`, load time).
 *
 * Callers pass the EFFECTIVE header name — the one that will actually be sent,
 * after their own defaulting has been applied.
 */
export function isBareAuthSchemePrefix(headerName: string, prefix: string): boolean {
  return AUTH_SCHEME_HEADERS.has(headerName.toLowerCase()) && BARE_AUTH_SCHEME.test(prefix);
}

/** RFC 9110 §5.5 `field-value`: HTAB, SP, VCHAR and obs-text (0x80-0xFF), nothing else. */
const HTTP_FIELD_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;

/** Whether `value` can be sent as an HTTP header value (no CR, LF, NUL, other control, > U+00FF). */
export function isHttpFieldValue(value: string): boolean {
  return HTTP_FIELD_VALUE.test(value);
}

/** A value the request cannot carry where the call places it. The message never quotes it. */
export abstract class UnsendableValueError extends Error {}

/**
 * A header value that is not an HTTP field value. Names the header, never the value: the
 * runtime's own `Headers` TypeError quotes the value in full, and a header value is often a secret.
 */
export class InvalidHeaderValueError extends UnsendableValueError {
  constructor(readonly header: string) {
    super(`Header "${header}" is not a valid HTTP field value`);
    this.name = "InvalidHeaderValueError";
  }
}

/** Throws {@link InvalidHeaderValueError} unless `value` is an HTTP field value. */
export function assertHttpFieldValue(header: string, value: string): void {
  if (!isHttpFieldValue(value)) throw new InvalidHeaderValueError(header);
}

/** A query parameter percent-encoding cannot write (a lone surrogate). */
export class UnencodableParameterError extends UnsendableValueError {
  constructor(parameter: string) {
    super(`Query parameter "${parameter}" cannot be percent-encoded`);
    this.name = "UnencodableParameterError";
  }
}

/**
 * A surrogate outside a pair, which `u` reads as one code point. Not `isWellFormed()`: the web app
 * type-checks this source against ES2020.
 */
const LONE_SURROGATE = /\p{Surrogate}/u;

/** Throws {@link UnencodableParameterError} unless {@link withQueryParameter} can write the pair. */
export function assertEncodableParameter(name: string, value: string): void {
  if (LONE_SURROGATE.test(name) || LONE_SURROGATE.test(value)) {
    throw new UnencodableParameterError(name);
  }
}

/** A credential the proxy writes as a query parameter; `value` is decoded. */
export interface QueryCredential {
  name: string;
  value: string;
}

/** Splits on the first `#` and `?` only: the pairs stay the bytes the caller wrote. */
function splitQuery(url: string): { base: string; pairs: string[]; hash: string } {
  const hashAt = url.indexOf("#");
  const hash = hashAt < 0 ? "" : url.slice(hashAt);
  const rest = hashAt < 0 ? url : url.slice(0, hashAt);
  const queryAt = rest.indexOf("?");
  const query = queryAt < 0 ? "" : rest.slice(queryAt + 1);
  return {
    base: queryAt < 0 ? rest : rest.slice(0, queryAt),
    pairs: query === "" ? [] : query.split("&"),
    hash,
  };
}

function joinQuery({ base, pairs, hash }: ReturnType<typeof splitQuery>): string {
  return `${base}${pairs.length > 0 ? "?" : ""}${pairs.join("&")}${hash}`;
}

function decodePair(pair: string): [name: string, value: string] {
  // The leading `&` keeps a pair's own `?`, which the constructor would strip.
  return [...new URLSearchParams(`&${pair}`)][0] ?? ["", ""];
}

/** What a masked credential value reads. */
export const QUERY_CREDENTIAL_PLACEHOLDER = "REDACTED";

/**
 * Whether `url` gives `name` (decoded) a value of its writer's own. The placeholder is not one: it
 * comes from following a URL {@link maskQueryCredential} went over.
 */
export function overridesQueryParameter(url: string, name: string): boolean {
  return splitQuery(url).pairs.some((pair) => {
    const [written, value] = decodePair(pair);
    return written === name && value !== QUERY_CREDENTIAL_PLACEHOLDER;
  });
}

/**
 * `url` with `name` written once, last: every pair of that decoded name goes, the others keep their
 * bytes and order (`searchParams.set` would re-serialize the whole query, which a signed one or a
 * strict upstream does not survive).
 */
export function withQueryParameter(url: string, name: string, value: string): string {
  const parts = splitQuery(url);
  const pairs = parts.pairs.filter((pair) => decodePair(pair)[0] !== name);
  pairs.push(`${encodeURIComponent(name)}=${encodeURIComponent(value)}`);
  return joinQuery({ ...parts, pairs });
}

/** `url` without the pairs that repeat `credential`, name and value both. */
export function withoutQueryCredential(url: string, credential: QueryCredential): string {
  const parts = splitQuery(url);
  const pairs = parts.pairs.filter((pair) => {
    const [name, value] = decodePair(pair);
    return name !== credential.name || value !== credential.value;
  });
  return joinQuery({ ...parts, pairs });
}

/** A regex source matching `text` raw or percent-encoded, whole or in part, at any nesting. */
function anySpelling(text: string, anyCase = false): string {
  const utf8 = new TextEncoder();
  return [...text]
    .map((char) => {
      const cases = new Set([char.toLowerCase(), char.toUpperCase()]);
      if (anyCase && cases.size > 1) {
        return `(?:${Array.from(cases, (spelling) => anySpelling(spelling)).join("|")})`;
      }
      const bytes = Array.from(utf8.encode(char), (byte) => {
        const hex = byte.toString(16).padStart(2, "0");
        const digits = hex.replace(/[a-f]/g, (digit) => `[${digit}${digit.toUpperCase()}]`);
        // The raw byte: how a header read as Latin-1 shows unencoded UTF-8.
        return `(?:\\x${hex}|%(?:25)*${digits})`;
      }).join("");
      if (char === " ") return `(?:${bytes}|${anySpelling("+")})`;
      return char > "\x7f" ? `(?:${char}|${bytes})` : bytes;
    })
    .join("");
}

/**
 * Compiles the replacement of every `name=value` pair repeating the credential by one whose value is
 * {@link QUERY_CREDENTIAL_PLACEHOLDER}: what an upstream echoes of its own query string, nested in a
 * `return_to=` or after a JSON `\u0026` included. The pair is matched, its name in any case, so a
 * short value corrupts nothing else. A longer value starting with the credential still holds it,
 * hence no right boundary.
 */
export function queryCredentialMask({ name, value }: QueryCredential): (text: string) => string {
  const pair = new RegExp(
    `(?:(?<![\\w.~-])|(?<=%(?:25)*[\\dA-Fa-f]{2}|\\\\u0026))(${anySpelling(name, true)}${anySpelling("=")})${anySpelling(value)}`,
    "g",
  );
  return (text) => text.replace(pair, `$1${QUERY_CREDENTIAL_PLACEHOLDER}`);
}

/** {@link queryCredentialMask} over one `text`. */
export function maskQueryCredential(text: string, credential: QueryCredential): string {
  return queryCredentialMask(credential)(text);
}
