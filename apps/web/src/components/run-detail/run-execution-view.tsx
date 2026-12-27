// SPDX-License-Identifier: Apache-2.0

import { useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useNavigationType, useSearchParams } from "react-router";
import { Check, Copy, Download, PanelRightOpen, SearchX } from "lucide-react";
import { useStore } from "zustand";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { ACTIVE_RUN_STATUSES, type EnrichedRun } from "@appstrate/shared-types";
import { Button } from "@appstrate/ui/components/button";
import { CopyButton } from "@appstrate/ui/components/copy-button";
import { DropdownMenuCheckboxItem, DropdownMenuItem } from "@appstrate/ui/components/dropdown-menu";
import { JsonView } from "@appstrate/ui/transcript/json-view";
import { handsOverCalls } from "@appstrate/ui/transcript/run-call";
import {
  filterTranscriptItems,
  transcriptAsText,
  transcriptBlocks,
  itemHoldsEntry,
  toolCallText,
  transcriptItems,
  TRANSCRIPT_FILTERS,
  type ToolCallItem,
  type TranscriptFilter,
  type TranscriptItem,
} from "@appstrate/ui/transcript/rows";
import { TranscriptBlocks } from "@appstrate/ui/transcript/transcript-view";
import type { TranscriptReading } from "@appstrate/ui/transcript/use-transcript";
import { useCopyToClipboard } from "@appstrate/ui/use-copy-to-clipboard";
import { openingAnswer, useGivenAnswerFacts } from "../../hooks/use-given-answer";
import { useActionCalls } from "../../hooks/use-integration-usage";
import { useUrlModal } from "../../hooks/use-url-modal";
import { useExchange } from "../../hooks/use-run-conversation";
import { useTranscriptWords } from "../../hooks/use-run-transcript";
import { useFillHeight } from "../../hooks/use-fill-height";
import { triggerBlobDownload } from "../../lib/blob-download";
import { isOwnExchange } from "../../lib/exchange-message";
import {
  ACTION_PARAM,
  ENTRY_PARAM,
  entryLink,
  journalAnchor,
  transcriptExport,
  transcriptIsWhole,
} from "../../lib/run-journal";
import { createThreadScroll, type ThreadScroll } from "../../lib/thread-scroll";
import { authStore } from "../../stores/auth-store";
import { CallDetail } from "../call-detail";
import { DetailSheet } from "../detail-sheet";
import { ListToolbar, type FilterSpec } from "../list-toolbar";
import { ThreadAnswerSkeleton } from "../loading-skeletons";
import { PageActionsMenu } from "../page-actions-menu";
import { EmptyState, ErrorState } from "../page-states";
import { MessageBox } from "../run-thread/message-box";
import { RunThread } from "../run-thread/run-thread";
import { ThreadScroller } from "../run-thread/thread-scroller";
import { TranscriptReadError } from "../transcript-read-error";
import { RunTranscriptScope } from "./run-transcript-scope";
import { useExternalToolFacts } from "./use-external-tool-facts";

const ENTRY_COMPANIONS = [ACTION_PARAM];

/**
 * The run's Journal: the thread of its exchange ({@link RunThread}) and the box to go on with it,
 * under a toolbar that acts on the run alone. Searched or filtered, its matching lines take the
 * place of the thread, which waits under them. A line opens in a sheet, an action as
 * {@link CallDetail} and any other entry as the API stores it, and its link (`?entry=`, with
 * `?action=` for one of the entry's actions) opens the thread on it.
 */
export function RunExecutionView({
  run,
  transcript,
  agentName,
  headerActions,
  initialFilter,
}: {
  run: EnrichedRun;
  transcript: TranscriptReading;
  agentName: string;
  headerActions?: ReactNode;
  /** The filter its address asks for. */
  initialFilter?: TranscriptFilter | undefined;
}) {
  const { t, i18n } = useTranslation(["agents", "common"]);
  const text = useTranscriptWords();
  const viewerId = useStore(authStore, (s) => s.user?.id);
  const running = (ACTIVE_RUN_STATUSES as ReadonlySet<string>).has(run.status);
  const handsOver = handsOverCalls(run);
  const entryParam = useUrlModal(ENTRY_PARAM, ENTRY_COMPANIONS);
  const actionId = useSearchParams()[0].get(ACTION_PARAM);
  const navigation = useNavigationType();
  // The entry whose detail the list itself opened: no reason to move the list.
  const [openedFromList, setOpenedFromList] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<string[]>(initialFilter ? [initialFilter] : []);
  const narrowed = filters.length > 0 || query.trim().length > 0;
  const reset = () => {
    setQuery("");
    setFilters([]);
  };
  // They act on one run: the next one of the exchange, which takes its place here, starts whole.
  const [narrowedRun, setNarrowedRun] = useState(run.id);
  if (narrowedRun !== run.id) {
    setNarrowedRun(run.id);
    reset();
  }
  const cardRef = useRef<HTMLDivElement>(null);
  const fillHeight = useFillHeight(cardRef);
  const { copied, copy } = useCopyToClipboard();

  const exchange = useExchange(run);
  // Oldest first, as they are read.
  const next = exchange.runs.filter((each) => each.previous_response_id === run.id).reverse();
  const [threadScroll] = useState(createThreadScroll);
  const [linesScroll] = useState(createThreadScroll);
  const scroll = narrowed ? linesScroll : threadScroll;
  const followed = useSyncExternalStore(scroll.subscribe, scroll.isFollowing, scroll.isFollowing);
  const field = run.message_field;
  // Until those that continue it are known, its own row says whether there are any.
  const goneOn = exchange.known ? next.length > 0 : (run.conversation?.total ?? 1) > 1;

  const normalizedQuery = query.trim().toLocaleLowerCase(i18n.language);
  const items = useMemo(
    () => transcriptItems(transcript.entries, transcript.live, { running, handsOver }),
    [transcript.entries, transcript.live, running, handsOver],
  );
  const shown = useMemo(
    () =>
      filterTranscriptItems(items, {
        filters: filters as TranscriptFilter[],
        query: normalizedQuery,
        locale: i18n.language,
        t: text.t,
      }),
    [items, filters, normalizedQuery, i18n.language, text],
  );

  const selected: PublicTranscriptEntry | null = entryParam.value
    ? (transcript.entries.find((entry) => entry.id === entryParam.value) ?? null)
    : null;
  const action = selected ? actionOf(items, selected.id, actionId) : undefined;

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
    const { filename, json } = transcriptExport(run.id, transcript.entries);
    triggerBlobDownload(json, filename);
  };
  const itemActions = (item: TranscriptItem) => {
    const { entryId } = item;
    return entryId ? (
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={t("log.details")}
        onClick={() => {
          setOpenedFromList(entryId);
          entryParam.open(entryId, item.kind === "tool" ? { [ACTION_PARAM]: item.callId } : {});
        }}
      >
        <PanelRightOpen />
      </Button>
    ) : null;
  };
  const whole = transcriptIsWhole(transcript.status);
  const focusEntryId = entryParam.value;
  const anchorEntryId = journalAnchor({ entry: focusEntryId, navigation, openedFromList });

  return (
    <div className="min-w-0">
      <ListToolbar
        search={{ value: query, onChange: setQuery, placeholder: t("log.search") }}
        filters={filterSpecs}
        onReset={reset}
        actions={
          <div className="flex items-center gap-2">
            {headerActions}
            <PageActionsMenu>
              <DropdownMenuItem
                disabled={!whole}
                onClick={() => void copy(transcriptAsText(shown, text.t))}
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

      {/* The Journal's own card: it ends where the page does, and its thread scrolls inside it. */}
      <div
        ref={cardRef}
        className="flex min-w-0 flex-col overflow-hidden rounded-lg border"
        style={{ height: fillHeight }}
      >
        <div className="relative min-h-0 flex-1">
          <RunThread
            run={run}
            exchange={exchange}
            next={next}
            current={{ focusEntryId, itemActions }}
            anchorEntryId={anchorEntryId}
            scroll={threadScroll}
            hidden={narrowed}
          />
          {narrowed && (
            <MatchingLines
              run={run}
              transcript={transcript}
              items={shown}
              running={running}
              focusEntryId={focusEntryId}
              itemActions={itemActions}
              anchorEntryId={anchorEntryId}
              scroll={linesScroll}
              start={running && threadScroll.isFollowing() ? "end" : "top"}
              onReset={reset}
            />
          )}
        </div>
        {field !== null && !goneOn && !exchange.loading && isOwnExchange(run, viewerId) && (
          <MessageBox run={run} field={field} agentName={agentName} />
        )}
      </div>

      <DetailSheet
        open={!!selected}
        onClose={entryParam.close}
        title={action ? toolCallText(action, text.t).label : t("log.inspectorTitle")}
        actions={
          selected && (
            <>
              <CopyButton
                variant="text"
                label={t("log.copyEntry")}
                value={JSON.stringify(selected, null, 2)}
              />
              <CopyButton
                variant="text"
                label={t("log.copyLink")}
                getValue={() =>
                  window.location.origin +
                  entryLink(window.location.pathname, selected.id, action?.callId)
                }
              />
            </>
          )
        }
      >
        {action ? (
          <RunActionDetail run={run} action={action} />
        ) : (
          selected && <JsonView value={selected} />
        )}
      </DetailSheet>
    </div>
  );
}

const askedOpen = (items: readonly TranscriptItem[]) =>
  Object.fromEntries(
    items.flatMap((item) =>
      item.kind === "message" && item.role === "user" ? [[item.id, true]] : [],
    ),
  );

/** The run's lines a search or a filter keeps, each on its own. */
function MatchingLines({
  run,
  transcript,
  items,
  running,
  focusEntryId,
  itemActions,
  anchorEntryId,
  scroll,
  start,
  onReset,
}: {
  run: EnrichedRun;
  transcript: TranscriptReading;
  items: readonly TranscriptItem[];
  running: boolean;
  focusEntryId: string | null;
  itemActions: (item: TranscriptItem) => ReactNode;
  anchorEntryId: string | null;
  scroll: ThreadScroll;
  start: "end" | "top";
  onReset: () => void;
}) {
  const { t } = useTranslation(["agents", "common"]);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  // What the run was asked is among what is searched: its words are in view.
  const opened = useMemo(() => ({ ...askedOpen(items), ...open }), [items, open]);
  const blocks = useMemo(() => transcriptBlocks(items, { fold: false }), [items]);
  // Never said to go on: the next run's half of an external call is told in the thread.
  const externalToolFacts = useExternalToolFacts(run, { turns: [], total: undefined });
  const answerFacts = useGivenAnswerFacts(run, !!openingAnswer(items));
  const { status, error, retry, retrying } = transcript;

  let body: ReactNode;
  if (items.length > 0) {
    body = (
      <TranscriptBlocks
        blocks={blocks}
        open={opened}
        onOpenChange={(id, next) => setOpen((prev) => ({ ...prev, [id]: next }))}
        running={running}
        focusEntryId={focusEntryId}
        itemActions={itemActions}
        externalTool={(item) =>
          item.kind === "client_result" && item.answer ? answerFacts : externalToolFacts(item)
        }
      />
    );
  } else if (status === "loading") body = <ThreadAnswerSkeleton />;
  else if (status !== "error") {
    body = (
      <EmptyState compact icon={SearchX} message={t("log.noMatches")} hint={t("log.noMatchesHint")}>
        <Button variant="ghost" size="sm" onClick={onReset}>
          {t("common:toolbar.clearAll")}
        </Button>
      </EmptyState>
    );
  }
  return (
    <RunTranscriptScope run={run} entries={transcript.entries}>
      <ThreadScroller
        runId={run.id}
        scroll={scroll}
        anchorEntryId={anchorEntryId}
        start={start}
        grows={running && items.length > 0}
        data-testid="matching-lines"
      >
        {status === "error" && (
          <TranscriptReadError
            error={error}
            onRetry={retry}
            retrying={retrying}
            partial={transcript.entries.length > 0}
          />
        )}
        {body}
      </ThreadScroller>
    </RunTranscriptScope>
  );
}

/** The action `?action=` names among those of entry `entryId`. */
function actionOf(
  items: readonly TranscriptItem[],
  entryId: string,
  callId: string | null,
): ToolCallItem | undefined {
  return items.find(
    (item): item is ToolCallItem =>
      item.kind === "tool" && item.callId === callId && itemHoldsEntry(item, entryId),
  );
}

/** An action of the run and the calls it made: none for a reader who may not read them. */
export function RunActionDetail({
  run,
  action,
}: {
  run: { id: string; spaceId: string };
  action: ToolCallItem;
}) {
  const calls = useActionCalls(run, action.callId, action.state !== "running");
  return (
    <>
      {calls.error && <ErrorState error={calls.error} compact />}
      <CallDetail
        calls={calls.data?.data ?? []}
        more={calls.data?.hasMore}
        action={{ state: "read", item: action }}
      />
    </>
  );
}
