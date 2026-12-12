// SPDX-License-Identifier: Apache-2.0

import type { UseMutationResult } from "@tanstack/react-query";
import { VIEW_AS_HEADER } from "@appstrate/core/permissions";
import { viewAsHeaderFor, viewAsStore } from "../stores/view-as-store";
import { currentRequestScope } from "./request-scope";

/**
 * The org/space/persona headers of a request, read from the address once (`currentRequestScope`).
 * `spaceId`, when given, is the space the request acts in, else the one the address names (none
 * under « Tous les espaces » and outside the Work frame). `previewing`: whether the caller's page
 * previews a persona, read reactively by a hook so a callback built on it changes identity when it
 * does (default: whether one is set now). The persona sent is the one the request's organization
 * takes when it leaves, so a callback outliving its page never carries one where none applies.
 */
export function buildScopingHeaders(
  previewing = viewAsStore.getState().persona !== null,
  spaceId?: string | null,
): Record<string, string> {
  const scope = currentRequestScope();
  const headers: Record<string, string> = {};
  if (scope.orgId) headers["X-Org-Id"] = scope.orgId;
  const space = spaceId === undefined ? scope.spaceId : spaceId;
  if (space) headers["X-Space-Id"] = space;
  const persona = previewing ? viewAsHeaderFor(scope.orgId, scope.orgId) : null;
  if (persona) headers[VIEW_AS_HEADER] = persona;
  return headers;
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
 * (none under « Tous les espaces » and on a package sheet).
 */
export function spaceHeader(spaceId?: string | null): { headers?: { "X-Space-Id": string } } {
  return spaceId ? { headers: { "X-Space-Id": spaceId } } : {};
}

/**
 * `init` naming `spaceId` as the space it acts in (`spaceHeader`), for a request whose options its
 * caller builds; a space `init` already names wins. Unchanged without `spaceId`.
 */
export function withSpaceHeader<T>(init: T, spaceId: string | null | undefined): T {
  if (!spaceId) return init;
  const own = (init as { headers?: Record<string, string> } | undefined)?.headers;
  return { ...init, headers: { "X-Space-Id": spaceId, ...own } };
}

/** The org/space header params of a typed-client query: scope is part of its React Query key. */
export function scopeHeader(orgId: string | null, spaceId: string | null) {
  return { "X-Org-Id": orgId ?? undefined, "X-Space-Id": spaceId ?? undefined };
}

/**
 * A typed-client mutation (`$api.useMutation`, whose caller passes the request options) whose
 * every request names `spaceId` (`withSpaceHeader`): the space its hook was rendered in.
 */
export function mutationInSpace<TData, TError, TVariables, TContext>(
  mutation: UseMutationResult<TData, TError, TVariables, TContext>,
  spaceId: string | null,
): UseMutationResult<TData, TError, TVariables, TContext> {
  type Args = Parameters<typeof mutation.mutate>;
  const named = ([variables, ...rest]: Args) =>
    [withSpaceHeader(variables, spaceId), ...rest] as Args;
  return {
    ...mutation,
    mutate: (...args) => mutation.mutate(...named(args)),
    mutateAsync: (...args) => mutation.mutateAsync(...named(args)),
  };
}
