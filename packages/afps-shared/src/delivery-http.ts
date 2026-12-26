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

/** The `delivery.http.in` values (AFPS §7.6) the proxy writes a credential at. */
export const HTTP_DELIVERY_PLACEMENTS = ["header", "query"] as const;

export type HttpDeliveryPlacement = (typeof HTTP_DELIVERY_PLACEMENTS)[number];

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
  Record<string, Required<Pick<HttpDeliveryConfig, "name" | "prefix" | "valueFrom">>>
> = {
  oauth2: {
    name: "Authorization",
    prefix: "Bearer ",
    valueFrom: { template: "{$credential.access_token}" },
  },
  api_key: {
    name: "X-Api-Key",
    prefix: "",
    valueFrom: { template: "{$credential.api_key}" },
  },
  basic: {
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

/**
 * A header value that is not an HTTP field value. Names the header, never the value: the
 * runtime's own `Headers` TypeError quotes the value in full, and a header value is often a secret.
 */
export class InvalidHeaderValueError extends Error {
  constructor(readonly header: string) {
    super(`Header "${header}" is not a valid HTTP field value`);
    this.name = "InvalidHeaderValueError";
  }
}

/** Throws {@link InvalidHeaderValueError} unless `value` is an HTTP field value. */
export function assertHttpFieldValue(header: string, value: string): void {
  if (!isHttpFieldValue(value)) throw new InvalidHeaderValueError(header);
}

/** A credential the proxy writes as a query parameter; `value` is decoded. */
export interface QueryCredential {
  name: string;
  value: string;
}

/** What a masked credential value reads. */
export const QUERY_CREDENTIAL_PLACEHOLDER = "REDACTED";

/**
 * Whether `url` gives `name` (decoded) a value of its writer's own. The placeholder is not one: it
 * comes from following a URL {@link maskQueryCredential} went over. A `url` that does not parse
 * gives none: refusing it is the sender's.
 */
export function overridesQueryParameter(url: string, name: string): boolean {
  const values = URL.parse(url)?.searchParams.getAll(name) ?? [];
  return values.some((value) => value !== QUERY_CREDENTIAL_PLACEHOLDER);
}

/**
 * `url` with `name` written once, last: every pair of that decoded name goes, the others keep their
 * bytes and order (`searchParams.set` would re-serialize the whole query, which a signed one or a
 * strict upstream does not survive).
 */
export function withQueryParameter(url: string, name: string, value: string): string {
  const next = new URL(url);
  const pairs = next.search === "" ? [] : next.search.slice(1).split("&");
  // The `&` keeps a pair's own leading `?`, which the constructor would strip.
  const kept = pairs.filter((pair) => !new URLSearchParams(`&${pair}`).has(name));
  const written = new URLSearchParams({ [name]: value }).toString().replace(/\+/g, "%20");
  // The setter strips one leading `?`: the query may start with its own.
  next.search = `?${[...kept, written].join("&")}`;
  return next.href;
}

const PERCENT = 0x25;
const HEX = "0123456789abcdef";

/**
 * The bytes `text` spells, and where each starts in it: percent-encoding undone at any nesting,
 * ASCII letters in lower case, `+` as a space. A char up to U+00FF is the byte a header read as
 * Latin-1 holds, any other its UTF-8 bytes. `starts` has one more entry, the end of `text`.
 */
function spelledBytes(text: string): { bytes: number[]; starts: number[] } {
  const utf8 = new TextEncoder();
  const bytes: number[] = [];
  const starts: number[] = [];
  const push = (byte: number, start: number) => {
    const letter = byte >= 0x41 && byte <= 0x5a;
    bytes.push(letter ? byte + 0x20 : byte === 0x2b ? 0x20 : byte);
    starts.push(start);
  };
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if (code <= 0xff) push(code, at);
    else {
      const char = String.fromCodePoint(text.codePointAt(at)!);
      for (const byte of utf8.encode(char)) push(byte, at);
      at += char.length - 1;
    }
    // A decoded byte may itself end an escape: `%2541` is `%41`, then `A`.
    while (bytes[bytes.length - 3] === PERCENT) {
      const high = HEX.indexOf(String.fromCharCode(bytes[bytes.length - 2]!));
      const low = HEX.indexOf(String.fromCharCode(bytes[bytes.length - 1]!));
      if (high < 0 || low < 0) break;
      const start = starts[starts.length - 3]!;
      bytes.length -= 3;
      starts.length -= 3;
      push(high * 16 + low, start);
    }
  }
  starts.push(text.length);
  return { bytes, starts };
}

/**
 * A function that gives a text with the value of every `name=value` pair repeating the credential
 * replaced by {@link QUERY_CREDENTIAL_PLACEHOLDER}: what an upstream echoes of its own query string,
 * nested in a `return_to=` included. The pair is matched, so a short value corrupts little else. No
 * boundary on either side: a longer value starting with the credential still holds it. Linear time
 * in the text: make it once per credential, then call it on each header.
 */
export function maskQueryCredential({ name, value }: QueryCredential): (text: string) => string {
  const spell = (v: string) => spelledBytes(new URLSearchParams([[name, v]]).toString()).bytes;
  const pair = spell(value);
  const valueAt = spell("").length;
  // Knuth-Morris-Pratt: `indexOf` is not linear on a pair that repeats itself. `shorter[n]` is the
  // longest start of the pair that also ends its first `n + 1` bytes.
  const shorter = [0];
  const advance = (matched: number, byte: number) => {
    while (matched > 0 && byte !== pair[matched]) matched = shorter[matched - 1]!;
    return byte === pair[matched] ? matched + 1 : 0;
  };
  for (let n = 1; n < pair.length; n++) shorter.push(advance(shorter[n - 1]!, pair[n]!));

  return (text) => {
    const { bytes, starts } = spelledBytes(text);
    let masked = "";
    let kept = 0;
    let matched = 0;
    for (let end = 1; end <= bytes.length; end++) {
      matched = advance(matched, bytes[end - 1]!);
      if (matched < pair.length) continue;
      masked +=
        text.slice(kept, starts[end - pair.length + valueAt]) + QUERY_CREDENTIAL_PLACEHOLDER;
      kept = starts[end]!;
      matched = 0;
    }
    return masked + text.slice(kept);
  };
}
