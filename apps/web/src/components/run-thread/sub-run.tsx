// SPDX-License-Identifier: Apache-2.0

/** A run a run of the thread launched: the shared block, its agent's tile and its files with it. */

import { useContext, useEffect, useEffectEvent } from "react";
import { AgentIcon } from "@appstrate/ui/transcript/agent-icon";
import { NestedRunBlock, type NestedRunBlockProps } from "@appstrate/ui/transcript/nested-run";
import { runCallLabel } from "@appstrate/ui/transcript/run-call";
import { useFiles } from "../../hooks/use-files";
import { useRowSpaceGrants } from "../../hooks/use-permissions";
import { LaunchedRunsContext } from "../../hooks/use-run-in-tree";
import { useRefreshSubRunFiles } from "../../hooks/use-run-transcript";
import type { TreeRun } from "../../hooks/use-run-tree";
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
  const packageId = run ? !run.package_ephemeral && run.packageId : call.packageId;
  const label = run?.agent_name ?? runCallLabel(item.arguments, call.packageId) ?? "";
  const onFilesPublished = useRefreshSubRunFiles(run?.id, run?.spaceId);
  return (
    <NestedRunBlock
      {...props}
      slot={{
        lead: packageId ? (
          <KnownAgentIcon packageId={packageId} label={label} />
        ) : (
          <AgentIcon agent={undefined} label={label} />
        ),
        under: run && run.file_counts.output > 0 && <SubRunFiles run={run} onOpen={onOpenFile} />,
        onFilesPublished,
      }}
    />
  );
}

/** What it published, read in its own space; a reader who may not read them is told by {@link SubRunFilesRefusal}. */
function SubRunFiles({ run, onOpen }: { run: TreeRun; onOpen: OpenFile | undefined }) {
  const { id, spaceId } = run;
  const count = run.file_counts.output;
  const readable = useRowSpaceGrants()(spaceId, "files:read");
  const query = useFiles({ runId: id, spaceId, purpose: "agent_output", limit: 100 });
  // Its row counts one the list does not hold yet: no event of the run's says it published.
  const catchUp = useEffectEvent((counted: number) => {
    if (query.data && query.data.data.length < counted) void query.refetch();
  });
  useEffect(() => catchUp(count), [count]);
  if (!readable) return null;
  return (
    <div className="flex flex-wrap gap-1.5 pb-1.5">
      <MessageFiles
        runId={id}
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
