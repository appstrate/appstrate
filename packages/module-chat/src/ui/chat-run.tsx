// SPDX-License-Identifier: Apache-2.0

/**
 * A run the conversation launched, as the thread draws it: the shared nested run
 * (`NestedRunBlock`, its transcript unfolding under it), with what the chat says of it. It follows
 * the run (`useRunStatus`), whose row the reply hands to the renderer (`useRunFacts`), and says
 * what is known of the runs below it once open; the agent's name and glyph, the run page's link,
 * the files it produced under it, re-read each time its transcript announces one (a file opens
 * only when the reader clicks it), the spark while the turn waits on it, the context panel's
 * reveal anchor. A live run the reader may not read says so rather than running forever.
 */

import * as React from "react";
import {
  NestedRunBlock,
  RunPageLink,
  type NestedRunBlockProps,
} from "@appstrate/ui/transcript/nested-run";
import {
  isTerminalRunStatus,
  launchEndKey,
  runCallLabel,
  runStatusLabel,
} from "@appstrate/ui/transcript/run-call";
import { NestedRunHostContext } from "@appstrate/ui/transcript/nested-run-host";
import { useCanIn, useChatHost } from "./runtime-context.ts";
import { REVEAL_RING_CLASS, useRevealAnchor } from "./reveal-tool-call.ts";
import { runReadAccess, useRunsBelow, useRunStatus } from "./use-run-status.ts";
import { extractRunFiles, mergeRunFiles, type ChatRunFile } from "./run-events.ts";
import { FileAttachment } from "./file-attachment.tsx";
import { AgentGlyph } from "./agent-glyph.tsx";
import { useKnownAgent } from "./use-chat-commands.ts";
import { ThinkingStatus } from "./thinking-status.tsx";

const UNDER_HEADER_CLASS = "pb-1.5";

function FileChips({ files, spaceId }: { files: ChatRunFile[]; spaceId?: string | undefined }) {
  if (files.length === 0) return null;
  return (
    <div className={`flex flex-wrap gap-1.5 ${UNDER_HEADER_CLASS}`}>
      {files.map((file) => (
        <FileAttachment
          key={file.id}
          file={{ id: file.id, name: file.name, mime: file.mime, ...(spaceId ? { spaceId } : {}) }}
        />
      ))}
    </div>
  );
}

/** Around what an open run did: what is known of the runs below it, whatever their depth. */
function RunsBelow({
  runId,
  spaceId,
  any,
  children,
}: {
  runId: string;
  spaceId: string | undefined;
  /** Its row counts some: without any, nothing is read. */
  any: boolean;
  children: React.ReactNode;
}) {
  const host = React.useContext(NestedRunHostContext);
  const runs = useRunsBelow(runId, spaceId, any);
  const value = React.useMemo(() => host && { ...host, runs }, [host, runs]);
  return <NestedRunHostContext value={value}>{children}</NestedRunHostContext>;
}

export function ChatRunBlock({
  props,
  waitedOn,
}: {
  props: NestedRunBlockProps;
  /** The running turn waits on its call: the turn's status region is its line's. */
  waitedOn: boolean;
}) {
  const { item, call } = props;
  const { t, runHref } = useChatHost();
  const canIn = useCanIn();
  const runId = call.runId ?? undefined;
  const { spaceId } = call;
  const result = item.response?.response;
  // Stable per result: the file union below memoizes on it.
  const initialFiles = React.useMemo(() => extractRunFiles(result), [result]);
  const label = runCallLabel(item.arguments);
  const live = useRunStatus(
    runId,
    call.status,
    call.packageId ?? (label?.startsWith("@") ? label : undefined),
    spaceId,
    runReadAccess((permission) => canIn(spaceId, permission)),
  );
  const { status } = live;
  const terminal = isTerminalRunStatus(status);
  const files = React.useMemo(
    () => mergeRunFiles(initialFiles, live.producedFiles),
    [initialFiles, live.producedFiles],
  );

  const agent = useKnownAgent(live.packageId ? { packageId: live.packageId, spaceId } : undefined);
  // An agent the reader's list does not hold: its row names it, its arguments may hold but its id.
  const title = agent?.title ?? live.agentName ?? label ?? t("run.fallbackLabel");
  // Without a run read nothing will ever report on a live run: say so, and link nowhere.
  const denied = !!runId && live.runDenied && !terminal;
  const href =
    runId && live.packageId && !live.runDenied
      ? runHref(live.packageId, runId, spaceId)
      : undefined;
  const anchor = useRevealAnchor(item.callId, runId);
  const launchEnd = launchEndKey(item, call);
  const announcement = terminal
    ? runStatusLabel(t, status)
    : launchEnd
      ? t(launchEnd)
      : denied
        ? t("run.noAccess")
        : "";

  return (
    <NestedRunBlock
      {...props}
      slot={{
        title,
        unreadable: denied,
        lead: waitedOn ? (
          <ThinkingStatus label={title} />
        ) : (
          <AgentGlyph agent={agent} label={title} />
        ),
        trailing: href ? <RunPageLink href={href} /> : null,
        under: (
          <>
            <span role="status" className="sr-only">
              {announcement}
            </span>
            <FileChips files={files} spaceId={spaceId} />
            {/* One page of at most 100 rows, not paged: a longer list says so. */}
            {live.producedFilesTruncated ? (
              <p className={`text-muted-foreground text-xs ${UNDER_HEADER_CLASS}`}>
                {t("run.filesTruncated")}
              </p>
            ) : null}
          </>
        ),
        around: runId
          ? (content) => (
              <RunsBelow runId={runId} spaceId={spaceId} any={live.hasSubRuns}>
                {content}
              </RunsBelow>
            )
          : undefined,
        root: { ...anchor, className: `rounded-sm ${REVEAL_RING_CLASS}` },
        onFilesPublished: live.refreshFiles,
      }}
    />
  );
}
