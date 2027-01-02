// SPDX-License-Identifier: Apache-2.0

import { startTransition } from "react";
import type { StoredFile } from "@appstrate/ui/files/uploads";
import type { FileHost } from "@appstrate/ui/schema-form";
import { uploads } from "../stores/uploads";
import { useCurrentSpaceId } from "./use-scope";
import { useWords } from "./use-words";

export interface FileHostGiven {
  /** The files its values already hold that the platform keeps: an address says nothing of one. */
  stored?: readonly StoredFile[];
  /** One more upload is on its way (1), or no longer (-1): its field holds no file until it lands. */
  onUploads?: (by: 1 | -1) => void;
}

/**
 * What a form's file fields have of this page. Their uploads are the page's, so that a launch finds
 * the file of an address whose time is over (`renewed`).
 */
export function useFileHost({ stored, onUploads }: FileHostGiven): FileHost {
  const words = useWords("settings", "common");
  const spaceId = useCurrentSpaceId() ?? undefined;
  return {
    ...words,
    upload: async (file, signal) => {
      onUploads?.(1);
      try {
        return await uploads.stage(file, spaceId, signal);
      } finally {
        // A transition, drawn last: the form tells the address of a file after a commit of its own.
        startTransition(() => onUploads?.(-1));
      }
    },
    fileOf: (uri) => uploads.fileOf(uri)?.file ?? stored?.find((each) => each.uri === uri),
  };
}
