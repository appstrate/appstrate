// SPDX-License-Identifier: Apache-2.0

/** What the page holds of the messages being written, whichever box shows them. */

import { createDrafts } from "@appstrate/ui/composer/drafts";
import { onOrgLeft } from "../lib/cache-org";
import { uploads } from "./uploads";

export const drafts = createDrafts(uploads);

// After the uploads: `./uploads`, read above, subscribed first.
onOrgLeft(drafts.clear);
