// SPDX-License-Identifier: Apache-2.0

import { VIEW_AS_HEADER } from "@appstrate/core/permissions";
import { viewAsHeaderFor } from "../stores/view-as-store";
import { currentRequestScope, type RequestScope } from "./request-scope";

/** The org/space/persona headers of `scope` previewed as `persona` (none when `null`). */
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
 * The org/space/persona headers a request carries by default, read when it leaves: the scope the
 * address names (`currentRequestScope`: no space under « Tous les espaces » and outside the Work
 * shell) and the persona that organization takes, so a request outliving its page never carries
 * one where none applies.
 */
export function buildScopingHeaders(): Record<string, string> {
  const scope = currentRequestScope();
  return scopingHeadersOf(scope, viewAsHeaderFor(scope.orgId, scope.orgId));
}

/**
 * Completes a typed-client request's scope with the headers it lacks. A request naming another
 * organization than the address's (a reader link) takes none of the address's scope: neither its
 * space nor its persona (the server judges the persona per org, so another space of the same org
 * keeps it). One that names no organization (the Account shell's reads) carries no persona,
 * whatever set it — the server refuses it there (`400 invalid_view_as`).
 */
export function applyScopingHeaders(headers: Headers, scoping: Record<string, string>): void {
  const otherOrg = headers.has("X-Org-Id") && headers.get("X-Org-Id") !== scoping["X-Org-Id"];
  if (!otherOrg) {
    for (const [k, v] of Object.entries(scoping)) if (!headers.has(k)) headers.set(k, v);
  }
  if (!headers.has("X-Org-Id")) headers.delete(VIEW_AS_HEADER);
}

/**
 * The header params (`params.header`, typed by the spec) naming the organization and the space a
 * typed-client request acts in: one a query keys on, one a write names when its address does not
 * (« Tous les espaces », a package sheet) or names another space. A header left `undefined` is the
 * middleware's to fill from the address (`applyScopingHeaders`). openapi-fetch merges
 * `params.header` after `init.headers`, and the middleware fills only what neither set.
 */
export function scopeHeader(scope: { orgId?: string | null; spaceId?: string | null }) {
  return { "X-Org-Id": scope.orgId ?? undefined, "X-Space-Id": scope.spaceId ?? undefined };
}
