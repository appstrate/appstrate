// SPDX-License-Identifier: Apache-2.0

/**
 * The file reader's address is the file's Studio address (`/o/<org>/s/<space|all>/files/<id>`): the
 * scope is the route's, so a link carries no context of its own. A file of another space than the
 * reader's working one (a list spanning spaces, the chat) is read through an explicit
 * {@link FileContext} on the request.
 */

import { fileRest, studioPath, type StudioScope } from "./addresses";

export interface FileContext {
  orgId: string;
  spaceId: string;
}

export function fileReaderPath(scope: StudioScope, fileId: string): string {
  return studioPath(scope, fileRest(fileId));
}

/** The shareable link. Call it on click: the origin is a browser fact. */
export function fileReaderUrl(scope: StudioScope, fileId: string): string {
  return `${window.location.origin}${fileReaderPath(scope, fileId)}`;
}

/**
 * The context a file of `spaceId` is read in: its own space when the reader stands in another or
 * in none (a list spanning spaces, « Tous les espaces », whose address names no space); none for
 * a file of the current space.
 */
export function otherSpaceFileContext(
  spaceId: string | undefined,
  orgId: string | null,
  currentSpaceId: string | null,
): FileContext | undefined {
  return spaceId && orgId && spaceId !== currentSpaceId ? { orgId, spaceId } : undefined;
}

/** `context` as request headers; without one the client's middleware sends the current scope. */
export function fileContextHeader(context: FileContext | undefined) {
  return context && { "X-Org-Id": context.orgId, "X-Space-Id": context.spaceId };
}
