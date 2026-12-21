// SPDX-License-Identifier: Apache-2.0

/** What a page drawing nested runs provides them (`nested-run.tsx`): where they are read, and which are open. */

import * as React from "react";
import type { TerminalRunStatus } from "@appstrate/core/run-status";
import type { RunTranscriptPageReader } from "./run-transcript.ts";

/** Where nested runs are read, and how a host links to one. */
export interface NestedRunHost {
  orgId: string;
  /**
   * The space a run is read in when its call names none: the space of the transcript around it;
   * `null` around a transcript read across spaces, where only a run that names its space opens.
   */
  spaceId: string | null;
  viewAs?: string | null | undefined;
  readPage: RunTranscriptPageReader;
  /** Every response a run's stream got that was not a stream (a refused persona ends its preview here). */
  onStreamRejected?: (res: Response) => unknown;
  /**
   * How runs ended, by id, as the platform lists them. A transcript alone misses an end nothing in
   * it tells: a child its parent cancelled, or one cancelled with its parent.
   */
  endedRuns?: ReadonlyMap<string, TerminalRunStatus> | undefined;
  /** The run's page; `undefined` when the reader has none to open. */
  runHref?: (run: { runId: string; spaceId: string; packageId?: string }) => string | undefined;
}

/** Without a host a run's header is drawn, and nothing opens. */
export const NestedRunHostContext = React.createContext<NestedRunHost | null>(null);

/** The runs open around this point, outermost first. */
export const OpenRunsContext = React.createContext<readonly string[]>([]);
