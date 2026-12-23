// SPDX-License-Identifier: Apache-2.0

/** A file is read, kept and deleted in its own space, named by a {@link FileContext}. */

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
 * A known file's own space. Named even where it is the one the page reads: under « Tous les
 * espaces » the address names none for the client's middleware to send.
 */
export function ownFileContext(
  spaceId: string | undefined,
  orgId: string | null,
): FileContext | undefined {
  return spaceId && orgId ? { orgId, spaceId } : undefined;
}

/** Its own space when the reader stands in another or in none; none for the current space's. */
export function otherSpaceFileContext(
  spaceId: string | undefined,
  orgId: string | null,
  currentSpaceId: string | null,
): FileContext | undefined {
  return spaceId !== currentSpaceId ? ownFileContext(spaceId, orgId) : undefined;
}

/** `context` as request headers; without one the client's middleware sends the current scope. */
export function fileContextHeader(context: FileContext | undefined) {
  return context && { "X-Org-Id": context.orgId, "X-Space-Id": context.spaceId };
}
