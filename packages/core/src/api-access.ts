// SPDX-License-Identifier: Apache-2.0

/**
 * An agent's limit on an integration's `api_call`:
 * `integrations_configuration.<id>._meta["dev.appstrate/api"]`. It only narrows the integration's
 * `authorized_uris`; no key means no limit, and a value that cannot be read allows nothing.
 */

import { z } from "zod";
import {
  canonicalUrl,
  matchesAuthorizedUriSpec,
  parseAuthorizedUriPattern,
} from "@appstrate/afps-shared/authorized-uris";
import { API_META_KEY } from "./integration.ts";
import { asRecord } from "./safe-json.ts";

/** The methods `api_call` takes (`apiCallRequestSchema`, which this package does not depend on). */
export const API_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;

/** Request headers some servers read as the method to run instead of the request line's. */
export const METHOD_OVERRIDE_HEADERS: readonly string[] = [
  "x-http-method-override",
  "x-http-method",
  "x-method-override",
];

/** Request headers some servers read as the path to serve instead of the request line's. */
export const URL_OVERRIDE_HEADERS: readonly string[] = ["x-original-url", "x-rewrite-url"];

const unique = (values: readonly string[]) => new Set(values).size === values.length;

const uriPatternSchema = z.string().superRefine((uri, ctx) => {
  const kind = parseAuthorizedUriPattern(uri).kind;
  // `path` (no `scheme://`) never matches an absolute URL; `{` would be a placeholder left unrendered.
  if (kind === "malformed" || kind === "path" || /[?#{]/.test(uri)) {
    ctx.addIssue({
      code: "custom",
      message: `"${uri}" must be an authorized_uris pattern with a scheme, without '?', '#' or '{'`,
    });
  }
});

export const apiAccessSchema = z
  .strictObject({
    methods: z
      .array(z.enum(API_METHODS))
      .min(1)
      .refine(unique, "methods must not repeat")
      .optional(),
    uris: z.array(uriPatternSchema).min(1).refine(unique, "uris must not repeat").optional(),
  })
  .refine((access) => access.methods !== undefined || access.uris !== undefined, {
    message: "give methods, uris or both",
  });

/** An absent key is no limit on that axis; an empty array (an unreadable value) allows nothing. */
export type ApiAccess = z.infer<typeof apiAccessSchema>;

/** The raw limit of one entry: `undefined` when none is set, a non-object `_meta` included. */
export function apiAccessValue(config: unknown): unknown {
  return asRecord(asRecord(config)._meta)[API_META_KEY];
}

/** The limit one `integrations_configuration` entry sets; `undefined` when it sets none. */
export function readApiAccess(config: unknown): ApiAccess | undefined {
  const value = apiAccessValue(config);
  if (value === undefined) return undefined;
  const parsed = apiAccessSchema.safeParse(value);
  return parsed.success ? parsed.data : { methods: [], uris: [] };
}

export function apiMethodAllowed(access: ApiAccess | undefined, method: string): boolean {
  const allowed: readonly string[] | undefined = access?.methods;
  return allowed === undefined || allowed.includes(method.toUpperCase());
}

/** The first of `names` that would take the request past the limit's methods or uris. */
export function apiOverrideHeader(access: ApiAccess, names: readonly string[]): string | undefined {
  const refused = [
    ...(access.methods ? METHOD_OVERRIDE_HEADERS : []),
    ...(access.uris ? URL_OVERRIDE_HEADERS : []),
  ];
  return names.find((name) => refused.includes(name.toLowerCase()));
}

/**
 * Whether the query asks for another method (`_method`: WordPress, Rails…). The key is read as
 * PHP names it: leading spaces dropped, cut at NUL or `[`, `.` and space turned into `_`.
 */
export function apiUrlNamesMethod(url: string): boolean {
  if (!URL.canParse(url)) return false;
  return [...new URL(url).searchParams.keys()].some(
    (key) =>
      key.replace(/^ +/, "").split(/[\0[]/)[0]!.replace(/[ .]/g, "_").toLowerCase() === "_method",
  );
}

/**
 * Whether the limit's `uris` cover `url`, read without its query and fragment: a `**` is never
 * satisfied from the query. A path whose percent-decoding holds a `..` segment matches nothing,
 * since an upstream that decodes `%2F` would walk out of the matched prefix. Under a `methods`
 * limit, a `_method` query key is never allowed.
 */
export function apiUrlAllowed(access: ApiAccess | undefined, url: string): boolean {
  if (access?.methods && apiUrlNamesMethod(url)) return false;
  if (access?.uris === undefined) return true;
  const canonical = canonicalUrl(url);
  if (canonical === undefined) return false;
  const bare = new URL(canonical);
  bare.search = "";
  bare.hash = "";
  const decoded = bare.pathname.replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
    String.fromCharCode(parseInt(hex, 16)),
  );
  if (decoded.split(/[/\\]/).includes("..")) return false;
  return access.uris.some((pattern) => matchesAuthorizedUriSpec(pattern, bare.href));
}

/** What the limit allows, completing "this agent's api_call …". */
export function describeApiAccess({ methods, uris }: ApiAccess): string {
  if (methods?.length === 0 || uris?.length === 0) {
    return "allows nothing (its limit cannot be read)";
  }
  const only = methods ? `${methods.join(", ")} only` : "only";
  if (!uris) return `allows ${only}`;
  return `allows ${only}${methods ? ", on" : ""} ${uris.join(", ")}`;
}

/**
 * The upload protocols the limit's methods can serve: each starts with a POST, then sends the
 * bytes with PATCH (tus) or PUT (the others).
 */
export function apiUploadProtocolsAllowed(
  access: ApiAccess | undefined,
  protocols: readonly string[],
): string[] {
  return protocols.filter(
    (protocol) =>
      apiMethodAllowed(access, "POST") &&
      apiMethodAllowed(access, protocol === "tus" ? "PATCH" : "PUT"),
  );
}

/** A tool's input schema, its `method` enum narrowed to what the limit allows. */
export function narrowApiCallSchema<T>(schema: T, access: ApiAccess | undefined): T {
  if (!access?.methods) return schema;
  const { properties } = schema as { properties: Record<string, { enum: string[] }> };
  const allowed = properties.method!.enum.filter((method) => apiMethodAllowed(access, method));
  // An empty enum is no valid schema: an unreadable limit is said in the description only.
  if (allowed.length === 0) return schema;
  return {
    ...schema,
    properties: { ...properties, method: { ...properties.method, enum: allowed } },
  };
}
