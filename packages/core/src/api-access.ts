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

/**
 * Whether the limit's `uris` cover `url`, read without its query and fragment: a `**` is never
 * satisfied from the query. A path whose percent-decoding holds a `..` segment matches nothing,
 * since an upstream that decodes `%2F` would walk out of the matched prefix.
 */
export function apiUrlAllowed(access: ApiAccess | undefined, url: string): boolean {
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
