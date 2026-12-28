// SPDX-License-Identifier: Apache-2.0

/** A run a run of the thread launched: the shared block, its agent's tile and its files with it. */

import { useContext } from "react";
import { NestedRunBlock, type NestedRunBlockProps } from "@appstrate/ui/transcript/nested-run";
import { runCallLabel } from "@appstrate/ui/transcript/run-call";
import { useFiles } from "../../hooks/use-files";
import { useRowSpaceGrants } from "../../hooks/use-permissions";
import { LaunchedRunsContext } from "../../hooks/use-run-in-tree";
import { useRefreshSubRunFiles } from "../../hooks/use-run-transcript";
import { isInFlight } from "../../lib/run-timeline";
import type { OpenFile } from "../side-panel/file-page";
import { KnownAgentIcon } from "./known-agent-icon";
import { FilesRefusal, MessageFiles } from "./message-files";

export function SubRunBlock({
  props,
  onOpenFile,
}: {
  props: NestedRunBlockProps;
  onOpenFile: OpenFile | undefined;
}) {
  const { item, call } = props;
  const run = useContext(LaunchedRunsContext).find(({ id }) => id === call.runId);
  const packageId = run ? (run.package_ephemeral ? null : run.packageId) : call.packageId;
  const label = run?.agent_name ?? runCallLabel(item.arguments, call.packageId) ?? "";
  const onFilesPublished = useRefreshSubRunFiles(run?.id, run?.spaceId);
  // Those its call lists hold their place before its row is read.
  const count = run?.file_counts.output ?? call.files ?? 0;
  return (
    <NestedRunBlock
      {...props}
      slot={{
        lead: <KnownAgentIcon packageId={packageId} label={label} />,
        under: call.runId && count > 0 && (
          <SubRunFiles
            runId={call.runId}
            spaceId={run?.spaceId ?? call.spaceId}
            count={count}
            onOpen={onOpenFile}
          />
        ),
        // Over, all it published is counted already.
        onFilesPublished: run && isInFlight(run) ? onFilesPublished : undefined,
      }}
    />
  );
}

/** What it published, read in its own space; a reader who may not read them is told by {@link SubRunFilesRefusal}. */
function SubRunFiles({
  runId,
  spaceId,
  count,
  onOpen,
}: {
  runId: string;
  spaceId: string | undefined;
  count: number;
  onOpen: OpenFile | undefined;
}) {
  const readable = useRowSpaceGrants()(spaceId, "files:read");
  const query = useFiles({ runId, spaceId, purpose: "agent_output", limit: 100 });
  if (!readable) return null;
  return (
    <div className="flex flex-wrap gap-1.5 pb-1.5">
      <MessageFiles
        runId={runId}
        direction="output"
        count={count}
        spaceId={spaceId}
        query={query}
        onOpen={onOpen}
      />
    </div>
  );
}

/** Said once under what run `runId` did, for all it launched whose files are not the reader's to see. */
export function SubRunFilesRefusal({
  runId,
  saidFor,
}: {
  runId: string;
  /** The space whose refusal the run's own files say already. */
  saidFor: string | undefined;
}) {
  const grants = useRowSpaceGrants();
  const refusing = new Set(
    useContext(LaunchedRunsContext).flatMap(({ origin_run_id, file_counts, spaceId }) =>
      origin_run_id === runId &&
      file_counts.output > 0 &&
      spaceId !== saidFor &&
      !grants(spaceId, "files:read")
        ? [spaceId]
        : [],
    ),
  );
  return [...refusing].map((spaceId) => <FilesRefusal key={spaceId} spaceId={spaceId} />);
}
