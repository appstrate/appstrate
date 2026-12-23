// SPDX-License-Identifier: Apache-2.0

/**
 * A run the conversation launched, as the thread draws it: the shared nested run
 * (`NestedRunBlock`) with what the chat adds to it: its row kept current (`useRunStatus`), which the
 * reply hands to the renderer (`useRunFacts`), its agent, link and files, and the turn's spark. A
 * live run the reader may not read says so rather than running forever. Once the platform shows the
 * agent's answer as it is, the answer takes the line's place ({@link AgentAnswer}).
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
  runCallStatus,
  runStatusLabel,
} from "@appstrate/ui/transcript/run-call";
import { RUN_HEAD_STACK_CLASS, RunHead } from "@appstrate/ui/transcript/run-head";
import { NestedRunHostContext } from "@appstrate/ui/transcript/nested-run-host";
import { useCanIn, useChatHost } from "./runtime-context.ts";
import { REVEAL_RING_CLASS, useRevealAnchor } from "./reveal-tool-call.ts";
import { runReadAccess, useRunsBelow, useRunStatus } from "./use-run-status.ts";
import { extractRunFiles, mergeRunFiles, type ChatRunFile } from "./run-events.ts";
import { FileAttachment } from "./file-attachment.tsx";
import { AgentGlyph } from "./agent-glyph.tsx";
import { useKnownAgent } from "./use-chat-commands.ts";
import { ThinkingStatus } from "./thinking-status.tsx";

function FileChips({ files, spaceId }: { files: ChatRunFile[]; spaceId?: string | undefined }) {
  if (files.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1.5 pb-1.5">
      {files.map((file) => (
        <FileAttachment
          key={file.id}
          file={{ id: file.id, name: file.name, mime: file.mime, ...(spaceId ? { spaceId } : {}) }}
        />
      ))}
    </div>
  );
}

function RunsBelow({
  runId,
  any,
  children,
}: {
  runId: string;
  /** Its row counts some: without any, nothing is read. */
  any: boolean;
  children: React.ReactNode;
}) {
  const host = React.useContext(NestedRunHostContext);
  const runs = useRunsBelow(runId, any);
  const value = React.useMemo(() => host && { ...host, runs }, [host, runs]);
  return <NestedRunHostContext value={value}>{children}</NestedRunHostContext>;
}

/**
 * What an agent answers the person, as it wrote it: who speaks, the link to its run, its files, its
 * text. A table wider than the frame scrolls inside it.
 */
function AgentAnswer({
  title,
  glyph,
  href,
  files,
  children,
  ...anchor
}: ReturnType<typeof useRevealAnchor> & {
  title: string;
  glyph: React.ReactNode;
  href: string | undefined;
  files: React.ReactNode;
  children: React.ReactNode;
}) {
  const { t } = useChatHost();
  return (
    <div
      {...anchor}
      role="group"
      aria-label={t("run.answerFrom", { agent: title })}
      className={`bg-primary/5 border-primary/25 isolate my-2 rounded-lg border px-3 py-1 ${REVEAL_RING_CLASS}`}
    >
      <RunHead lead={glyph} controls={href ? <RunPageLink href={href} /> : null}>
        <span className={RUN_HEAD_STACK_CLASS}>
          <span className="text-foreground min-w-0 font-medium wrap-anywhere">{title}</span>
        </span>
      </RunHead>
      {files}
      <div className="pb-2 [&_table]:block [&_table]:overflow-x-auto">{children}</div>
    </div>
  );
}

export function ChatRunBlock({
  props,
  waitedOn,
  answer = null,
}: {
  props: NestedRunBlockProps;
  /** The turn waits on it: its line holds the turn's status region. */
  waitedOn: boolean;
  /** The agent's answer, drawn, when the person reads it as it is. */
  answer?: React.ReactNode;
}) {
  const { item, call } = props;
  const { t, runHref } = useChatHost();
  const canIn = useCanIn();
  const runId = call.runId ?? undefined;
  const { spaceId } = call;
  const result = item.response?.response;
  // Stable per result: the file union below memoizes on it.
  const initialFiles = React.useMemo(() => extractRunFiles(result), [result]);
  const label = runCallLabel(item.arguments, call.packageId);
  const host = React.useContext(NestedRunHostContext);
  const facts = runId ? host?.runs?.get(runId) : undefined;
  const live = useRunStatus(
    runId,
    call.status,
    call.packageId ?? (label?.startsWith("@") ? label : undefined),
    runReadAccess((permission) => canIn(spaceId, permission)),
  );
  const status = runCallStatus(item, call, facts);
  const terminal = isTerminalRunStatus(status);
  const files = React.useMemo(
    () => mergeRunFiles(initialFiles, live.producedFiles),
    [initialFiles, live.producedFiles],
  );

  const agent = useKnownAgent(live.packageId ? { packageId: live.packageId, spaceId } : undefined);
  // An agent the reader's list does not hold: its row names it, its arguments may hold but its id.
  const title = agent?.title ?? facts?.name ?? label ?? t("run.fallbackLabel");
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

  const glyph = <AgentGlyph agent={agent} label={title} />;
  const fileChips = <FileChips files={files} spaceId={spaceId} />;

  return (
    <>
      {/* Outside what it speaks of: the answer taking the line's place does not say the end again. */}
      <span role="status" className="sr-only">
        {announcement}
      </span>
      {answer ? (
        <AgentAnswer {...anchor} title={title} glyph={glyph} href={href} files={fileChips}>
          {answer}
        </AgentAnswer>
      ) : (
        <NestedRunBlock
          {...props}
          slot={{
            title,
            unreadable: denied,
            lead: waitedOn ? <ThinkingStatus label={title} /> : glyph,
            trailing: href ? <RunPageLink href={href} /> : null,
            under: fileChips,
            around: runId
              ? (content) => (
                  <RunsBelow runId={runId} any={(facts?.subRuns?.total ?? 0) > 0}>
                    {content}
                  </RunsBelow>
                )
              : undefined,
            root: { ...anchor, className: `rounded-sm ${REVEAL_RING_CLASS}` },
            onFilesPublished: live.refreshFiles,
          }}
        />
      )}
    </>
  );
}
