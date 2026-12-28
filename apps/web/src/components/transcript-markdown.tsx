// SPDX-License-Identifier: Apache-2.0

import type { TranscriptMarkdown } from "@appstrate/ui/transcript/transcript-markdown";
import { Markdown } from "./markdown";

/** The renderer of what a model wrote, in the classes of a prose. */
export const markdownIn = (prose: string): TranscriptMarkdown =>
  function transcriptMarkdown(text) {
    return (
      <Markdown noRemoteImages prose={prose}>
        {text}
      </Markdown>
    );
  };
