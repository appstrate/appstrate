// SPDX-License-Identifier: Apache-2.0

import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useRunTranscript,
  type RunTranscriptPageReader,
} from "@appstrate/ui/transcript/run-transcript";
import { handsOverCalls, isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import type { TranscriptReading } from "@appstrate/ui/transcript/use-transcript";
import type { TranscriptText } from "@appstrate/ui/transcript/transcript-text";
import { usePublishedFiles } from "@appstrate/ui/transcript/published-files";
import type { NestedRunHost } from "@appstrate/ui/transcript/nested-run-host";
import { transcriptItems, type ToolCallItem } from "@appstrate/ui/transcript/rows";
import type { EnrichedRun } from "@appstrate/shared-types";
import { client } from "../api/client";
import { ApiError, isUnreadable } from "../api/errors";
import { invalidateOrgDetail, invalidatePaths, runKeys, runTreeKeys } from "../lib/query-keys";
import { actionsOfCall } from "../lib/integration-calls";
import { isInFlight } from "../lib/run-timeline";
import { scopeHeader } from "../lib/scoping-headers";
import { useViewAsHeader } from "../stores/view-as-store";
import { endPreviewIfRefused } from "../lib/view-as-refusal";
import type { IntegrationCall } from "./use-integration-usage";
import { useRunPageLink } from "./use-run-page-href";
import { useSpaceReadScope } from "./use-org-scope";
import { useCurrentOrgId } from "./use-scope";

/** The words a transcript is drawn with: the `chat` namespace its keys name, in the reader's language. */
export function useTranscriptWords(runsAs?: TranscriptText["runsAs"]): TranscriptText {
  const { t, i18n } = useTranslation("chat");
  return useMemo(
    () => ({
      t: (key: string, params?: Record<string, string | number>) => t(key, params ?? {}),
      locale: i18n.language,
      runsAs,
    }),
    [t, i18n.language, runsAs],
  );
}

/** A page of a run's transcript through the typed client; a run the reader cannot see is `null`. */
export const readRunTranscriptPage: RunTranscriptPageReader = async (runId, query, scope) => {
  try {
    const { data } = await client.GET("/api/runs/{id}/transcript", {
      params: {
        path: { id: runId },
        query: { ...(query.after ? { after: query.after } : {}), limit: query.limit },
        header: scopeHeader(scope),
      },
    });
    return data ?? null;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
};

/**
 * The transcript of `run`, read in its own space, live while the run goes. Nothing is read until the
 * run is known: only its status says whether a stream is needed.
 */
export function useRunTranscriptIn(
  run: Pick<EnrichedRun, "id" | "spaceId" | "status"> | null | undefined,
): TranscriptReading {
  const orgId = useCurrentOrgId();
  const viewAs = useViewAsHeader();
  return useRunTranscript((orgId && run?.id) || null, {
    orgId: orgId ?? "",
    spaceId: run?.spaceId ?? "",
    viewAs,
    readPage: readRunTranscriptPage,
    onStreamRejected: endPreviewIfRefused,
    over: isTerminalRunStatus(run?.status),
  });
}

/** The lines of `run`'s transcript, what is being written (`live`) after what is recorded. */
export function useRunItems(
  run: Parameters<typeof handsOverCalls>[0] & Pick<EnrichedRun, "status">,
  entries: TranscriptReading["entries"],
  live: TranscriptReading["live"],
) {
  const running = isInFlight(run);
  const handsOver = handsOverCalls(run);
  return useMemo(
    () => transcriptItems(entries, live, { running, handsOver }),
    [entries, live, running, handsOver],
  );
}

/**
 * Where an agent's action stands for its reader; `unavailable`: its run, or it, is not theirs to
 * read; `several`: nothing tells which of the run's it is.
 */
export type ActionReading =
  | { state: "reading" }
  | { state: "read"; item: ToolCallItem }
  | { state: "unavailable" }
  | { state: "several" }
  | { state: "failed"; error: unknown };

/** The action a call was made for, read in the call's own space; `undefined` when none is known. */
export function useCallAction(call: IntegrationCall): ActionReading | undefined {
  const { runId, tool_call_id: toolCallId, spaceId } = call;
  const known = runId !== null && toolCallId !== null;
  const { header, enabled } = useSpaceReadScope("runs:read", spaceId);
  const params = { path: { id: runId ?? "" }, query: { tool_call_id: toolCallId ?? "" }, header };
  const read = useQuery({
    // By call: what was read for another one of its id may be older than its own action.
    queryKey: ["get", "/api/runs/{id}/transcript", { params }, call.id],
    queryFn: async ({ signal }) =>
      (await client.GET("/api/runs/{id}/transcript", { params, signal })).data!,
    enabled: known && enabled,
  });
  if (!known) return undefined;
  if (!enabled) return { state: "unavailable" };
  if (read.data) {
    // Whether the run still runs is not known here: an action without an answer says nothing of it.
    const items = transcriptItems(read.data.data, [], { running: true });
    const [item, ...others] = actionsOfCall(call, items);
    // On a page not read, another may bear its id.
    if (others.length > 0 || read.data.hasMore) return { state: "several" };
    return item ? { state: "read", item } : { state: "unavailable" };
  }
  const error: unknown = read.error;
  if (!error) return { state: "reading" };
  return isUnreadable(error) ? { state: "unavailable" } : { state: "failed", error };
}

/**
 * Where the runs a transcript names are read, a run in `spaceId` (the transcript's own space) by
 * default, their pages, and what is known of them (`runs`); `null` outside an organization.
 */
export function useNestedRunHost(
  spaceId: string | null | undefined,
  runs: NestedRunHost["runs"],
): NestedRunHost | null {
  const orgId = useCurrentOrgId();
  const viewAs = useViewAsHeader();
  const runPage = useRunPageLink();
  return useMemo(
    () =>
      orgId && spaceId
        ? {
            orgId,
            spaceId,
            viewAs,
            readPage: readRunTranscriptPage,
            onStreamRejected: endPreviewIfRefused,
            runs,
            runHref: ({ runId, spaceId: runSpace, packageId = null }) =>
              runPage({ id: runId, spaceId: runSpace, packageId }),
          }
        : null,
    [orgId, spaceId, viewAs, runs, runPage],
  );
}

/**
 * Re-reads what a file run `runId` published moves: the file lists, the run's file counts, the
 * organization's storage use.
 */
function useRefreshPublishedFiles(runId: string | undefined, spaceId: string | null | undefined) {
  const qc = useQueryClient();
  const orgId = useCurrentOrgId();
  return () => {
    void invalidatePaths(qc, ["/api/files"]);
    void qc.invalidateQueries({ queryKey: runKeys.detail(orgId, spaceId, runId) });
    void invalidateOrgDetail(qc);
  };
}

/** {@link useRefreshPublishedFiles} for a run another one launched: the row it is listed by counts them. */
export function useRefreshSubRunFiles(runId: string | undefined, spaceId: string | undefined) {
  const qc = useQueryClient();
  const refresh = useRefreshPublishedFiles(runId, spaceId);
  return () => {
    refresh();
    void qc.invalidateQueries({ queryKey: runTreeKeys.all });
    void invalidatePaths(qc, ["/api/orgs/{orgId}/runs"]);
  };
}

/**
 * {@link useRefreshPublishedFiles}, each time the transcript gains a `file_published` step after it
 * was first read.
 */
export function useRefreshOnPublishedFiles(
  transcript: TranscriptReading,
  runId: string | undefined,
  spaceId: string | null | undefined,
) {
  usePublishedFiles(transcript, useRefreshPublishedFiles(runId, spaceId));
}
