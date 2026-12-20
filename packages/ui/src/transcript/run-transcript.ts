// SPDX-License-Identifier: Apache-2.0

/**
 * A run's transcript, as every surface reads it (its page's Journal, a run nested in a chat
 * turn): `GET /api/runs/{id}/transcript` page by page, then the realtime transcript stream. The
 * host says how a page is read (its typed client, the chat's transport); this module owns where.
 */

import { useMemo } from "react";
import { realtimeTranscriptUrl } from "@appstrate/core/realtime-url";
import {
  TRANSCRIPT_PAGE,
  useTranscript,
  type TranscriptReading,
  type TranscriptSource,
} from "./use-transcript.ts";

export interface RunTranscriptScope {
  orgId: string;
  spaceId: string;
  /** The role preview the reader is in, carried by the stream's query. */
  viewAs?: string | null | undefined;
}

/**
 * Reads one page of run `runId`'s transcript after `after` (`null`: from the first), at most
 * `limit` entries; `null` when the run does not exist for the reader (its 404).
 */
export type RunTranscriptPageReader = (
  runId: string,
  query: { after: string | null; limit: number },
  scope: RunTranscriptScope,
) => Promise<{ data: readonly unknown[]; hasMore: boolean } | null>;

export function runTranscriptSource(
  runId: string,
  scope: RunTranscriptScope,
  readPage: RunTranscriptPageReader,
  onStreamRejected?: TranscriptSource["onStreamRejected"],
): TranscriptSource {
  return {
    ...(onStreamRejected ? { onStreamRejected } : {}),
    key: `${scope.orgId}:${scope.spaceId}:${runId}:${scope.viewAs ?? ""}`,
    loadPage: (after) => readPage(runId, { after, limit: TRANSCRIPT_PAGE }, scope),
    streamUrl: (after) =>
      realtimeTranscriptUrl({
        runId,
        orgId: scope.orgId,
        spaceId: scope.spaceId,
        after,
        viewAs: scope.viewAs ?? null,
      }),
  };
}

/** Follows run `runId`'s transcript while mounted; `null` follows nothing. */
export function useRunTranscript(
  runId: string | null,
  scope: RunTranscriptScope & {
    readPage: RunTranscriptPageReader;
    onStreamRejected?: TranscriptSource["onStreamRejected"];
  },
): TranscriptReading {
  const { orgId, spaceId, viewAs, readPage, onStreamRejected } = scope;
  const source = useMemo(
    () =>
      runId
        ? runTranscriptSource(runId, { orgId, spaceId, viewAs }, readPage, onStreamRejected)
        : null,
    [runId, orgId, spaceId, viewAs, readPage, onStreamRejected],
  );
  return useTranscript(source);
}
