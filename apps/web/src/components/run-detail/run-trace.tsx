// SPDX-License-Identifier: Apache-2.0

import { useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router";
import {
  Check,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  Download,
  PanelRightOpen,
  SearchX,
} from "lucide-react";
import { asRecord } from "@appstrate/core/safe-json";
import { ACTIVE_RUN_STATUSES, type EnrichedRun } from "@appstrate/shared-types";
import { Button } from "@appstrate/ui/components/button";
import { DropdownMenuCheckboxItem, DropdownMenuItem } from "@appstrate/ui/components/dropdown-menu";
import { handsOverCalls, isRunCall } from "@appstrate/ui/transcript/run-call";
import {
  filterTranscriptItems,
  foundInside,
  transcriptAsText,
  transcriptItems,
  TRANSCRIPT_FILTERS,
  type TranscriptFilter,
  type TranscriptItem,
} from "@appstrate/ui/transcript/rows";
import {
  TRACE_PROSE_CLASS,
  TranscriptMarkdownContext,
} from "@appstrate/ui/transcript/transcript-markdown";
import { ToolCallLine } from "@appstrate/ui/transcript/tool-call-line";
import { TranscriptBlocks } from "@appstrate/ui/transcript/transcript-view";
import { InputFold } from "@appstrate/ui/transcript/turn";
import type { TranscriptReading } from "@appstrate/ui/transcript/use-transcript";
import { useCopyToClipboard } from "@appstrate/ui/use-copy-to-clipboard";
import { useFiles } from "../../hooks/use-files";
import { openingAnswer, useGivenAnswerFacts } from "../../hooks/use-given-answer";
import { useTranscriptWords } from "../../hooks/use-run-transcript";
import { triggerBlobDownload } from "../../lib/blob-download";
import {
  ACTION_PARAM,
  ENTRY_PARAM,
  lineOf,
  parseTraceFilter,
  TRACE_FILTER_PARAM,
  transcriptExport,
  transcriptIsWhole,
} from "../../lib/run-trace";
import type { RunPanelState } from "../../lib/run-panel";
import { createThreadScroll } from "../../lib/thread-scroll";
import { TOOLBAR_PHONE_ICON, TOOLBAR_PHONE_LABEL } from "../../lib/toolbar-button";
import { HeaderActionButton } from "../header-action-button";
import { ListToolbar, type FilterSpec } from "../list-toolbar";
import { ThreadAnswerSkeleton } from "../loading-skeletons";
import { PageActionsMenu } from "../page-actions-menu";
import { EmptyState } from "../page-states";
import { ThreadScroller } from "../run-thread/thread-scroller";
import { markdownIn } from "../transcript-markdown";
import { TranscriptReadError } from "../transcript-read-error";
import type { OpenFile } from "../side-panel/file-page";
import { PreviousRunLine } from "./previous-run-line";
import { RunInput } from "./run-input";
import { RunTranscriptScope } from "./run-transcript-scope";
import { useExternalToolFacts } from "./use-external-tool-facts";

const traceMarkdown = markdownIn(TRACE_PROSE_CLASS);

/** What `chosen` holds the line of the run's input by, which is no entry. */
const INPUT = "input";

/** A line that opens as a page: a call, unless its line is a run or the frame of an external tool. */
const opensAsPage = (item: TranscriptItem) =>
  item.kind === "tool" && !item.client && !isRunCall(item);
/** A line with a text to unfold. */
const unfolds = (item: TranscriptItem) =>
  item.kind === "reasoning" || (item.kind === "message" && item.role !== "assistant");

/**
 * What run `run` was launched with, the run it continues then its input, and all it recorded, each entry
 * on its own line, under what searches, filters, copies and exports them. A text unfolds under its
 * line, a call opens as a page. Its address opens it on a filter (`?traceFilter=`) or on a line
 * (`?entry=`, with `?action=` for one of the entry's actions), marked, its text unfolded: mounted anew
 * for another address. It fills its tab of the side panel and scrolls inside.
 */
export function RunTrace({
  run,
  transcript,
  left,
  onOpenLine,
  onOpenFile,
}: {
  run: EnrichedRun;
  transcript: TranscriptReading;
  /** The line whose page the reader comes back from: marked, and in view if they turned to it. */
  left: RunPanelState["line"];
  /** Opens the page of a line, by its id; its calls are `among` those a search or a filter keeps. */
  onOpenLine: (id: string, among: string[] | undefined) => void;
  onOpenFile: OpenFile;
}) {
  const { t, i18n } = useTranslation(["agents", "common", "chat"]);
  const words = useTranscriptWords();
  const [params] = useSearchParams();
  const entryParam = params.get(ENTRY_PARAM);
  const { entries, live, status } = transcript;
  const running = (ACTIVE_RUN_STATUSES as ReadonlySet<string>).has(run.status);
  const handsOver = handsOverCalls(run);
  const { copied, copy } = useCopyToClipboard();
  const [scroll] = useState(createThreadScroll);
  const followed = useSyncExternalStore(scroll.subscribe, scroll.isFollowing, scroll.isFollowing);

  const [query, setQuery] = useState("");
  // A line the address names is never hidden by a filter it also carries.
  const [filters, setFilters] = useState<string[]>(() => {
    const filter = entryParam === null && parseTraceFilter(params.get(TRACE_FILTER_PARAM));
    return filter ? [filter] : [];
  });
  /** What « Unfold all » or « Fold all » last did, until a search opens what it finds. */
  const [all, setAll] = useState<boolean | null>(null);
  /** What the reader opened or closed since: a line closed before a search is open once found. */
  const [chosen, setChosen] = useState<Record<string, boolean>>({});

  const search = (next: string) => {
    setQuery(next);
    if (all === false) setAll(null);
    setChosen((prev) => Object.fromEntries(Object.entries(prev).filter(([, opened]) => opened)));
  };
  const reset = () => {
    search("");
    setFilters([]);
  };
  const toggleAll = () => {
    setAll(all !== true);
    setChosen({});
  };

  const normalizedQuery = query.trim().toLocaleLowerCase(i18n.language);
  const items = useMemo(
    () => transcriptItems(entries, live, { running, handsOver }),
    [entries, live, running, handsOver],
  );
  const shown = useMemo(
    () =>
      filterTranscriptItems(items, {
        filters: filters as TranscriptFilter[],
        query: normalizedQuery,
        locale: i18n.language,
        t: words.t,
      }),
    [items, filters, normalizedQuery, i18n.language, words],
  );
  const focus = lineOf(items, entryParam, params.get(ACTION_PARAM));

  const marked = left?.id ?? focus?.id;

  const found = (item: TranscriptItem) =>
    normalizedQuery !== "" &&
    foundInside(item, { query: normalizedQuery, locale: i18n.language, t: words.t });
  const opensItself = (item: TranscriptItem) =>
    item === focus || (item.kind === "message" && item.role === "user") || found(item);
  const open: Record<string, boolean> = {};
  for (const item of shown) {
    // A run it launched is read once open: only its reader, or the address, opens it.
    open[item.id] =
      item.kind === "tool" && isRunCall(item)
        ? item === focus && all !== false
        : (all ?? opensItself(item));
  }

  const filterSpecs: FilterSpec[] = [
    {
      id: "kind",
      label: t("log.filterType"),
      values: filters,
      options: TRANSCRIPT_FILTERS.map((value) => ({ value, label: t(`log.kind.${value}`) })),
      onChange: setFilters,
    },
  ];
  const exportJson = () => {
    const { filename, json } = transcriptExport(run.id, entries);
    triggerBlobDownload(json, filename);
  };
  const everything = normalizedQuery === "" && filters.length === 0;
  const openLine = (id: string) =>
    onOpenLine(
      id,
      everything ? undefined : shown.flatMap((item) => (item.kind === "tool" ? [item.id] : [])),
    );
  const itemActions = (item: TranscriptItem) =>
    item.entryId && !opensAsPage(item) ? (
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={t("log.details")}
        onClick={() => openLine(item.id)}
      >
        <PanelRightOpen />
      </Button>
    ) : null;

  // Never said to go on: the next run's half of an external call is told in the Journal.
  const externalToolFacts = useExternalToolFacts(run, { turns: [], total: undefined });
  const answerFacts = useGivenAnswerFacts(run, !!openingAnswer(items));
  const whole = transcriptIsWhole(status);
  // The message received holds it too: it stays folded, and a search or a filter finds it there.
  const inputCount = everything ? Object.keys(asRecord(run.input)).length : 0;
  const files = useFiles({
    runId: run.id,
    limit: 100,
    enabled: inputCount > 0 && run.file_counts.input > 0,
  });
  const FoldIcon = all ? ChevronsDownUp : ChevronsUpDown;

  let body: ReactNode = null;
  if (shown.length > 0) {
    body = (
      <TranscriptBlocks
        blocks={shown}
        open={{ ...open, ...chosen }}
        onOpenChange={(id, next) => setChosen((prev) => ({ ...prev, [id]: next }))}
        running={running}
        focusItemId={marked}
        itemActions={itemActions}
        externalTool={(item) =>
          item.kind === "client_result" && item.answer ? answerFacts : externalToolFacts(item)
        }
        slots={{
          toolLine: (props) => (
            <ToolCallLine
              {...props}
              inList
              onOpen={() => openLine(props.item.id)}
              trailing={
                found(props.item) && (
                  <span className="shrink-0 text-xs">{t("log.foundInside")}</span>
                )
              }
            />
          ),
        }}
      />
    );
  } else if (status === "loading") body = <ThreadAnswerSkeleton />;
  else if (items.length > 0) {
    body = (
      <EmptyState compact icon={SearchX} message={t("log.noMatches")} hint={t("log.noMatchesHint")}>
        <Button variant="ghost" size="sm" onClick={reset}>
          {t("common:toolbar.clearAll")}
        </Button>
      </EmptyState>
    );
  } else if (status !== "error") {
    body = (
      <p className="text-muted-foreground text-sm">
        {t(running ? "chat:transcript.run.empty" : "chat:transcript.run.none")}
      </p>
    );
  }

  return (
    <div className="flex h-full min-w-0 flex-col">
      <div className="shrink-0 px-4 pt-4">
        <ListToolbar
          search={{ value: query, onChange: search, placeholder: t("log.search") }}
          filters={filterSpecs}
          onReset={reset}
          actions={
            <div className="flex items-center gap-2">
              <HeaderActionButton
                className={TOOLBAR_PHONE_ICON}
                disabled={inputCount === 0 && !shown.some(unfolds)}
                onClick={toggleAll}
              >
                <FoldIcon />
                <span className={TOOLBAR_PHONE_LABEL}>
                  {t(all ? "log.collapseAll" : "log.expandAll")}
                </span>
              </HeaderActionButton>
              <PageActionsMenu>
                <DropdownMenuItem
                  disabled={!whole}
                  onClick={() => void copy(transcriptAsText(shown, words.t))}
                >
                  {copied ? <Check /> : <Copy />}
                  {copied ? t("common:btn.copied") : t("log.copyTranscript")}
                </DropdownMenuItem>
                <DropdownMenuItem disabled={!whole} onClick={exportJson}>
                  <Download />
                  {t("log.exportJson")}
                </DropdownMenuItem>
                <DropdownMenuCheckboxItem
                  closeOnClick
                  checked={followed}
                  onCheckedChange={(checked) => scroll.follow(checked)}
                >
                  {t("log.autoScroll")}
                </DropdownMenuCheckboxItem>
              </PageActionsMenu>
            </div>
          }
        />
      </div>

      <RunTranscriptScope run={run} entries={entries}>
        <ThreadScroller
          runId={run.id}
          scroll={scroll}
          itemId={left ? (left.turned ? left.id : null) : (focus?.id ?? null)}
          inPanel
          start={running ? "end" : "top"}
          grows={running && shown.length > 0}
        >
          {status === "error" && (
            <TranscriptReadError
              error={transcript.error}
              onRetry={transcript.retry}
              retrying={transcript.retrying}
              partial={entries.length > 0}
            />
          )}
          <div>
            {everything && <PreviousRunLine run={run} />}
            {inputCount > 0 && (
              <InputFold
                label={t("run.thread.input", { count: inputCount })}
                open={chosen[INPUT] ?? all ?? false}
                onOpenChange={(next) => setChosen((prev) => ({ ...prev, [INPUT]: next }))}
              >
                <RunInput run={run} files={files} onOpenFile={onOpenFile} />
              </InputFold>
            )}
            <TranscriptMarkdownContext value={traceMarkdown}>{body}</TranscriptMarkdownContext>
          </div>
        </ThreadScroller>
      </RunTranscriptScope>
    </div>
  );
}
