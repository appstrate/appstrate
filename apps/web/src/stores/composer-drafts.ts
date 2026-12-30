// SPDX-License-Identifier: Apache-2.0

/** What the page holds of the messages being written, whichever box shows them, and their files. */

import { UPLOAD_LIFETIME_SECONDS } from "@appstrate/core/storage";
import { createDrafts } from "@appstrate/ui/composer/drafts";
import { createUploads } from "@appstrate/ui/composer/uploads";
import { uploadInSpace } from "../api/uploads";
import { cacheOrgStore } from "../lib/cache-org";
import { queryClient } from "../lib/query-client";
import { invalidateOrgDetail } from "../lib/query-keys";

export const uploads = createUploads({
  lifeMs: UPLOAD_LIFETIME_SECONDS * 1000,
  upload: async (file, spaceId, signal) => {
    const uri = await uploadInSpace(file, spaceId, signal);
    // The storage gauge counts durable files, made slightly after: it reads what is there so far.
    void invalidateOrgDetail(queryClient);
    return uri;
  },
});

export const drafts = createDrafts(uploads);

// Left, for another one or with the session. The first one settles in: what is there is its own.
cacheOrgStore.subscribe(({ orgId }, left) => {
  if (left.orgId === null || left.orgId === orgId) return;
  uploads.clear();
  drafts.clear();
});
