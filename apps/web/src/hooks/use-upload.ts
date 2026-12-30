// SPDX-License-Identifier: Apache-2.0

/**
 * THE uploader every file input uses: the page's (`stores/composer-drafts.ts`), so that a launch
 * finds the file of an address whose time is over (`withLiveUploads`).
 */

import { useCallback } from "react";
import type { UploadFn } from "@appstrate/ui/schema-form";
import { uploads } from "../stores/composer-drafts";
import { useCurrentSpaceId } from "./use-scope";

/** The chat stages in the caller's personal space; else the address's. */
export const useUploadInSpace = () => uploads.stage;

export function useUploadClient(): UploadFn {
  const spaceId = useCurrentSpaceId() ?? undefined;
  return useCallback((file, signal) => uploads.stage(file, spaceId, signal), [spaceId]);
}
