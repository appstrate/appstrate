// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import {
  followToolBatch,
  type ToolBatch,
  type ToolBatchReview,
  type ToolDecisionState,
} from "../lib/tool-batch-decision";

const NOTHING: ToolBatch = { tools: [], undecidable: [] };

/**
 * The batch on screen and its selection, as `ToolBatchList` takes them: what was shown stays until
 * `decision` settles, whatever `live` becomes ({@link followToolBatch}).
 */
export function useToolBatchReview(live: ToolBatch | null, decision: ToolDecisionState) {
  const [review, setReview] = useState<ToolBatchReview | null>(null);
  const current = followToolBatch(review, live, decision);
  if (current !== review) setReview(current);
  return {
    ...(current?.batch ?? NOTHING),
    unticked: current?.unticked ?? new Set<string>(),
    onChange: (unticked: ReadonlySet<string>) => setReview(current && { ...current, unticked }),
  };
}
