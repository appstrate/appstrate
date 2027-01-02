// SPDX-License-Identifier: Apache-2.0

/** The files the page uploads, for its forms and its messages. */

import { UPLOAD_LIFETIME_SECONDS } from "@appstrate/core/storage";
import { createUploads } from "@appstrate/ui/files/uploads";
import { uploadInSpace } from "../api/uploads";
import { onOrgLeft } from "../lib/cache-org";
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

onOrgLeft(uploads.clear);
