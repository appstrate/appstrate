// SPDX-License-Identifier: Apache-2.0

/**
 * A run the conversation launched, as the thread draws it: the shared nested run
 * (`NestedRunBlock`, its transcript unfolding under it), with what the chat says of it. Its live
 * status (the run's own stream, `useRunStatus`), the agent's name and glyph, the run page's link,
 * the files it produced under it, re-read each time its transcript announces one (the one file of
 * a run the user watched end opens by itself),
 * the spark while the turn waits on it, the context panel's reveal anchor. A live run the reader
 * may not read says so rather than running forever.
 */

import * as React from "react";
import { ExternalLinkIcon } from "lucide-react";
import { NestedRunBlock, type NestedRunBlockProps } from "@appstrate/ui/transcript/nested-run";
import { runCallLabel } from "@appstrate/ui/transcript/run-call";
import type { RunStatus } from "@appstrate/core/run-status";
import { useCanIn, useChatHost } from "./runtime-context.ts";
import { REVEAL_RING_CLASS, useRevealAnchor } from "./reveal-tool-call.ts";
import { runReadAccess, useRunStatus } from "./use-run-status.ts";
import {
  autoPresentFile,
  extractRunFiles,
  isRunAutoPresentEligible,
  isTerminalStatus,
  mergeRunFiles,
  runStatusLineKey,
  type ChatRunFile,
} from "./run-events.ts";
import { callPhase } from "./chat-call.ts";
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

export function ChatRunBlock({
  props,
  waitedOn,
}: {
  props: NestedRunBlockProps;
  /** The running turn's last block: while its call runs, the turn waits on it. */
  waitedOn: boolean;
}) {
  const { item, call } = props;
  const { t, openFile, runHref } = useChatHost();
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
  // `useRunStatus` seeds its status at mount: a launch result turning terminal later reaches here.
  const status =
    live.status ?? (isTerminalStatus(call.status) ? (call.status as RunStatus) : undefined);
  const terminal = isTerminalStatus(status);
  const files = React.useMemo(
    () => mergeRunFiles(initialFiles, live.producedFiles),
    [initialFiles, live.producedFiles],
  );

  // A run that mounted settled belongs to history: never let old runs fight over the panel. One
  // the reader watched end opens its one file, once.
  const [autoPresentEligible] = React.useState(() =>
    isRunAutoPresentEligible(callPhase(item), call.status),
  );
  const presented = React.useMemo(
    () => autoPresentFile({ files, status, sweepDone: live.sweepDone }),
    [files, status, live.sweepDone],
  );
  const hasPresented = React.useRef(false);
  React.useEffect(() => {
    if (!autoPresentEligible || !runId || !presented || hasPresented.current) return;
    hasPresented.current = true;
    openFile({ id: presented.id, name: presented.name, ...(spaceId && { spaceId }) });
  }, [autoPresentEligible, openFile, presented, runId, spaceId]);

  const agent = useKnownAgent(live.packageId ? { packageId: live.packageId, spaceId } : undefined);
  const title = agent?.title ?? label ?? t("run.fallbackLabel");
  // Without a run read nothing will ever report on a live run: say so, and link nowhere.
  const denied = !!runId && live.runDenied && !terminal;
  const holdsStatus = waitedOn && item.state === "running";
  const href =
    runId && live.packageId && !live.runDenied
      ? runHref(live.packageId, runId, spaceId)
      : undefined;
  const anchor = useRevealAnchor(item.callId, runId);
  const announcement = terminal
    ? t(runStatusLineKey(status))
    : call.launchFailed
      ? t("run.launchFailed")
      : denied
        ? t("run.noAccess")
        : "";

  return (
    <NestedRunBlock
      {...props}
      slot={{
        title,
        status,
        unreadable: denied,
        lead: holdsStatus ? (
          <ThinkingStatus label={title} />
        ) : (
          <AgentGlyph agent={agent} label={title} />
        ),
        trailing: href ? (
          <a
            href={href}
            className="hover:text-foreground flex h-full shrink-0 items-center"
            title={t("run.openPage")}
            aria-label={t("run.openPage")}
          >
            <ExternalLinkIcon className="size-3.5" />
          </a>
        ) : null,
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
        root: { ...anchor, className: `rounded-sm ${REVEAL_RING_CLASS}` },
        onFilesPublished: live.refreshFiles,
      }}
    />
  );
}
