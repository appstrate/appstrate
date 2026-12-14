// SPDX-License-Identifier: Apache-2.0

import { VIEW_AS_HEADER } from "@appstrate/core/permissions";
import { viewAsHeaderFor } from "../stores/view-as-store";
import { currentRequestScope, type RequestScope } from "./request-scope";

export function scopingHeadersOf(
  scope: RequestScope,
  persona: string | null,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (scope.orgId) headers["X-Org-Id"] = scope.orgId;
  if (scope.spaceId) headers["X-Space-Id"] = scope.spaceId;
  if (persona) headers[VIEW_AS_HEADER] = persona;
  return headers;
}

/**
 * The org/space/persona headers a request carries by default, read when it leaves, so a request
 * outliving its page never carries a scope its address no longer names.
 */
export function buildScopingHeaders(): Record<string, string> {
  const scope = currentRequestScope();
  return scopingHeadersOf(scope, viewAsHeaderFor(scope.orgId, scope.orgId));
}

/**
 * A request naming another organization than the address's takes none of its scope, persona
 * included; one naming no organization carries no persona (`400 invalid_view_as`).
 */
export function applyScopingHeaders(headers: Headers, scoping: Record<string, string>): void {
  const otherOrg = headers.has("X-Org-Id") && headers.get("X-Org-Id") !== scoping["X-Org-Id"];
  if (!otherOrg) {
    for (const [k, v] of Object.entries(scoping)) if (!headers.has(k)) headers.set(k, v);
  }
  if (!headers.has("X-Org-Id")) headers.delete(VIEW_AS_HEADER);
}

/** `params.header` naming org and space; a header left `undefined` is the middleware's to fill. */
export function scopeHeader(scope: { orgId?: string | null; spaceId?: string | null }) {
  return { "X-Org-Id": scope.orgId ?? undefined, "X-Space-Id": scope.spaceId ?? undefined };
}
