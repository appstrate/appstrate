// SPDX-License-Identifier: Apache-2.0

/** What the lines of agents share with what stands among them (`components/agent-line.tsx`). */

import type { EnrichedRun } from "@appstrate/shared-types";
import { isInFlight } from "./run-timeline";

/** A line's box: the room before its tile, then two lines of text. */
export const AGENT_LINE_CLASS = "flex min-h-13 items-center gap-1.5 py-1.5 pr-4";
export const agentLinePadding = (gutter: boolean) => (gutter ? "pl-2" : "pl-4");

/** It goes, or an agent below it does. */
export const agentGoes = (run: Pick<EnrichedRun, "status" | "sub_runs">) =>
  isInFlight(run) || (run.sub_runs?.active ?? 0) > 0;
