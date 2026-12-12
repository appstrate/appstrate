// SPDX-License-Identifier: Apache-2.0

import { VIEW_AS_HEADER } from "@appstrate/core/permissions";
import { getViewAsHeader, viewAsHeaderFor } from "../stores/view-as-store";
import { currentRequestScope, intentOf } from "./request-scope";

/**
 * The org/space/persona headers for hand-rolled fetches that bypass the typed
 * client. A hook caller passes the persona and space it read reactively, so a
 * callback built on them changes identity when either does; the persona sent is
 * the one the request's organization takes when it leaves (`viewAsHeaderFor`), so a
 * callback outliving its page never carries one where none applies.
 */
export function buildScopingHeaders(
  viewAs = getViewAsHeader(),
  spaceId = currentRequestScope().spaceId,
): Record<string, string> {
  const headers: Record<string, string> = {};
  const { orgId } = currentRequestScope();
  if (orgId) headers["X-Org-Id"] = orgId;
  if (spaceId) headers["X-Space-Id"] = spaceId;
  const persona = viewAs ? viewAsHeaderFor(orgId) : null;
  if (persona) headers[VIEW_AS_HEADER] = persona;
  return headers;
}

/** The scoping headers the address gives a request of `method` (`lib/request-scope.ts`). */
export function addressScopingHeaders(method: string): Record<string, string> {
  return buildScopingHeaders(undefined, currentRequestScope(intentOf(method)).spaceId);
}

/**
 * Completes a typed-client request's scope with the headers it lacks. The persona
 * follows the organization the request itself names, not the address: one that
 * names another org (a reader link) leaves the previewed context, so it carries no
 * persona (the server judges the persona per org, so another space of the same org
 * keeps it); one that names none (the Account frame's reads) carries no persona,
 * whatever set it — the server refuses it there (`400 invalid_view_as`).
 */
export function applyScopingHeaders(headers: Headers, scoping: Record<string, string>): void {
  const otherOrg = headers.has("X-Org-Id") && headers.get("X-Org-Id") !== scoping["X-Org-Id"];
  for (const [k, v] of Object.entries(scoping)) {
    if (!headers.has(k) && !(otherOrg && k === VIEW_AS_HEADER)) headers.set(k, v);
  }
  if (!headers.has("X-Org-Id")) headers.delete(VIEW_AS_HEADER);
}

/**
 * The request options naming the space a typed-client request acts in (spread into the
 * options): none without `spaceId`, so the middleware scopes it to the space the address names
 * (none under « Tous les espaces » for a read).
 */
export function spaceHeader(spaceId?: string | null): { headers?: { "X-Space-Id": string } } {
  return spaceId ? { headers: { "X-Space-Id": spaceId } } : {};
}

/** The org/space header params of a typed-client query: scope is part of its React Query key. */
export function scopeHeader(orgId: string | null, spaceId: string | null) {
  return { "X-Org-Id": orgId ?? undefined, "X-Space-Id": spaceId ?? undefined };
}
