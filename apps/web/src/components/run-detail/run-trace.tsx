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
import { CopyButton } from "@appstrate/ui/components/copy-button";
import { DropdownMenuCheckboxItem, DropdownMenuItem } from "@appstrate/ui/components/dropdown-menu";
import { JsonView } from "@appstrate/ui/transcript/json-view";
import { handsOverCalls, isRunCall } from "@appstrate/ui/transcript/run-call";
import {
  filterTranscriptItems,
  foundInside,
  toolCallText,
  transcriptAsText,
  transcriptItems,
  TRANSCRIPT_FILTERS,
  type TranscriptFilter,
  type TranscriptItem,
} from "@appstrate/ui/transcript/rows";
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
  entryLink,
  lineOf,
  parseTraceFilter,
  TRACE_FILTER_PARAM,
  transcriptExport,
  transcriptIsWhole,
} from "../../lib/run-trace";
import { createThreadScroll } from "../../lib/thread-scroll";
import { TOOLBAR_PHONE_ICON, TOOLBAR_PHONE_LABEL } from "../../lib/toolbar-button";
import { DetailSheet } from "../detail-sheet";
import { HeaderActionButton } from "../header-action-button";
import { ListToolbar, type FilterSpec } from "../list-toolbar";
import { ThreadAnswerSkeleton } from "../loading-skeletons";
import { PageActionsMenu } from "../page-actions-menu";
import { EmptyState } from "../page-states";
import { ThreadCard } from "../run-thread/thread-card";
import { ThreadScroller } from "../run-thread/thread-scroller";
import { TranscriptReadError } from "../transcript-read-error";
import { RunActionDetail } from "./run-action-detail";
import { RunInput } from "./run-input";
import { RunTranscriptScope } from "./run-transcript-scope";
import { useExternalToolFacts } from "./use-external-tool-facts";

/** What `chosen` holds the line of the run's input by, which is no entry. */
const INPUT = "input";

/**
 * The input run `run` was launched with, then all it recorded, each entry on its own line, under what
 * searches, filters, copies and exports them. Its address opens it on a filter (`?traceFilter=`) or on
 * a line (`?entry=`, with `?action=` for one of the entry's actions), marked and unfolded: mounted anew
 * for another address.
 */
export function RunTrace({ run, transcript }: { run: EnrichedRun; transcript: TranscriptReading }) {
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
  const [detailId, setDetailId] = useState<string | null>(null);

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

  const opensItself = (item: TranscriptItem) =>
    item === focus ||
    (item.kind === "message" && item.role === "user") ||
    (normalizedQuery !== "" &&
      foundInside(item, { query: normalizedQuery, locale: i18n.language, t: words.t }));
  const open: Record<string, boolean> = {};
  for (const item of shown) {
    // A run it launched is read once open: only its reader, or the address, opens it.
    open[item.id] =
      item.kind === "tool" && isRunCall(item)
        ? item === focus && all !== false
        : (all ?? opensItself(item));
  }

  const detail = items.find(({ id }) => id === detailId);
  const entry = detail && entries.find(({ id }) => id === detail.entryId);
  const action = detail?.kind === "tool" ? detail : undefined;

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
  const itemActions = (item: TranscriptItem) =>
    item.entryId ? (
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={t("log.details")}
        onClick={() => setDetailId(item.id)}
      >
        <PanelRightOpen />
      </Button>
    ) : null;

  // Never said to go on: the next run's half of an external call is told in the Journal.
  const externalToolFacts = useExternalToolFacts(run, { turns: [], total: undefined });
  const answerFacts = useGivenAnswerFacts(run, !!openingAnswer(items));
  const whole = transcriptIsWhole(status);
  // The message received holds it too, for a search or a filter to find.
  const inputCount =
    normalizedQuery === "" && filters.length === 0 ? Object.keys(asRecord(run.input)).length : 0;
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
        focusItemId={focus?.id}
        itemActions={itemActions}
        externalTool={(item) =>
          item.kind === "client_result" && item.answer ? answerFacts : externalToolFacts(item)
        }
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
    <div className="min-w-0">
      <ListToolbar
        search={{ value: query, onChange: search, placeholder: t("log.search") }}
        filters={filterSpecs}
        onReset={reset}
        actions={
          <div className="flex items-center gap-2">
            <HeaderActionButton className={TOOLBAR_PHONE_ICON} onClick={toggleAll}>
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

      <ThreadCard>
        <RunTranscriptScope run={run} entries={entries}>
          <ThreadScroller
            runId={run.id}
            scroll={scroll}
            itemId={focus?.id ?? null}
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
              {inputCount > 0 && (
                <InputFold
                  label={t("run.thread.input", { count: inputCount })}
                  open={chosen[INPUT] ?? all ?? true}
                  onOpenChange={(next) => setChosen((prev) => ({ ...prev, [INPUT]: next }))}
                >
                  <RunInput run={run} files={files} />
                </InputFold>
              )}
              {body}
            </div>
          </ThreadScroller>
        </RunTranscriptScope>
      </ThreadCard>

      <DetailSheet
        open={!!entry}
        onClose={() => setDetailId(null)}
        title={action ? toolCallText(action, words.t).label : t("log.inspectorTitle")}
        actions={
          entry && (
            <>
              <CopyButton
                variant="text"
                label={t("log.copyEntry")}
                value={JSON.stringify(entry, null, 2)}
              />
              <CopyButton
                variant="text"
                label={t("log.copyLink")}
                getValue={() =>
                  window.location.origin +
                  entryLink(window.location.pathname, entry.id, action?.callId)
                }
              />
            </>
          )
        }
      >
        {action ? (
          <RunActionDetail run={run} action={action} />
        ) : (
          entry && <JsonView value={entry} />
        )}
      </DetailSheet>
    </div>
  );
}
