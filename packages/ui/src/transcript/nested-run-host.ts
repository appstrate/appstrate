// SPDX-License-Identifier: Apache-2.0

/** What a page drawing nested runs provides them (`nested-run.tsx`): where they are read, and which are open. */

import * as React from "react";
import type { RunStatus } from "@appstrate/core/run-status";
import type { RunTranscriptPageReader } from "./run-transcript.ts";

/** What a run's row says of it: its line reads the same whichever transcript it is in. */
export interface RunFacts {
  status: RunStatus;
  /** Its agent's name; `null` when its row has none: the call's arguments name it. */
  name: string | null;
  /** In ms; `null` until it is known. */
  duration: number | null;
  /** The tools it called; `null` when they were not counted. */
  toolCalls: number | null;
  /** The runs below it, at every depth; `null` without any. `failed`: `failed` or `timeout`. */
  subRuns: { total: number; failed: number } | null;
}

/** Where nested runs are read, what is known of them, and how a host links to one. */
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
  /** What the host knows of the runs drawn, by id: a transcript does not tell its runs' rows. */
  runs?: ReadonlyMap<string, RunFacts> | undefined;
  /** The run's page; `undefined` when the reader has none to open. */
  runHref?: (run: { runId: string; spaceId: string; packageId?: string }) => string | undefined;
}

/** Without a host a run's header is drawn, and nothing opens. */
export const NestedRunHostContext = React.createContext<NestedRunHost | null>(null);

/** The runs open around this point, outermost first. */
export const OpenRunsContext = React.createContext<readonly string[]>([]);
