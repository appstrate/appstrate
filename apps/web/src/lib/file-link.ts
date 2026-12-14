// SPDX-License-Identifier: Apache-2.0

/** A file of another space than the working one is read through an explicit {@link FileContext}. */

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

/** Its own space when the reader stands in another or in none; none for the current space's. */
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
