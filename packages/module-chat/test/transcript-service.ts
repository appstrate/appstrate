// SPDX-License-Identifier: Apache-2.0

import type { ChatPlatformDeps } from "../src/platform-services.ts";
import {
  appendTranscriptEntries,
  listServedEntries,
  listTranscriptEntries,
  NOTHING_WITHHELD,
} from "../../../apps/api/src/services/state/transcript.ts";

/** The platform's transcript store as the module reaches it, minus the live channel. */
export const transcriptService: ChatPlatformDeps["transcript"] = {
  append: (orgId, owner, entries, tx) =>
    appendTranscriptEntries(
      { orgId },
      owner,
      entries,
      tx as Parameters<typeof appendTranscriptEntries>[3],
    ),
  list: (orgId, chatSessionId, page) => listTranscriptEntries({ orgId }, { chatSessionId }, page),
  listServed: (orgId, chatSessionId, page) =>
    listServedEntries({ orgId }, { chatSessionId }, page, NOTHING_WITHHELD),
  openLive: () => Promise.reject(new Error("no live channel in this test")),
};
