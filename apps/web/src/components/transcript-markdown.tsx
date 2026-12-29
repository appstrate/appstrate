// SPDX-License-Identifier: Apache-2.0

import {
  TRACE_PROSE_CLASS,
  type TranscriptMarkdown,
} from "@appstrate/ui/transcript/transcript-markdown";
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

/** What the model wrote, in a Trace and on the page of one of its lines. */
export const traceMarkdown = markdownIn(TRACE_PROSE_CLASS);
