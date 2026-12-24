// SPDX-License-Identifier: Apache-2.0

import { useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useNavigationType, useSearchParams } from "react-router";
import {
  ArrowDown,
  Check,
  Copy,
  Download,
  PanelRightOpen,
  ScrollText,
  SearchX,
} from "lucide-react";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { ACTIVE_RUN_STATUSES, type EnrichedRun } from "@appstrate/shared-types";
import { Button } from "@appstrate/ui/components/button";
import { CopyButton } from "@appstrate/ui/components/copy-button";
import { DropdownMenuCheckboxItem, DropdownMenuItem } from "@appstrate/ui/components/dropdown-menu";
import { JsonView } from "@appstrate/ui/transcript/json-view";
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
import { TranscriptView } from "@appstrate/ui/transcript/transcript-view";
import { TranscriptTextContext } from "@appstrate/ui/transcript/transcript-text";
import { NestedRunHostContext } from "@appstrate/ui/transcript/nested-run-host";
import { OpenRunScope } from "@appstrate/ui/transcript/nested-run";
import type { TranscriptReading } from "@appstrate/ui/transcript/use-transcript";
import { useCopyToClipboard } from "@appstrate/ui/use-copy-to-clipboard";
import { useActionCalls } from "../../hooks/use-integration-usage";
import { useUrlModal } from "../../hooks/use-url-modal";
import { useLaunchedRunFacts } from "../../hooks/use-run-in-tree";
import { useNestedRunHost, useTranscriptWords } from "../../hooks/use-run-transcript";
import { useFillHeight } from "../../hooks/use-fill-height";
import { triggerBlobDownload } from "../../lib/blob-download";
import {
  ACTION_PARAM,
  ENTRY_PARAM,
  entryLink,
  journalAnchor,
  transcriptExport,
  transcriptIsWhole,
} from "../../lib/run-journal";
import { CallDetail } from "../call-detail";
import { DetailSheet } from "../detail-sheet";
import { ListToolbar, type FilterSpec } from "../list-toolbar";
import { JournalRowsSkeleton } from "../loading-skeletons";
import { PageActionsMenu } from "../page-actions-menu";
import { EmptyState, ErrorState } from "../page-states";
import { TranscriptReadError } from "../transcript-read-error";
import { useExternalToolFacts } from "./use-external-tool-facts";

const ENTRY_COMPANIONS = [ACTION_PARAM];

/**
 * Around a run's transcript (its Journal): the words it is drawn with, where the runs it names are
 * read (in its own space), what those it launched are at, and the run marked open so a run naming
 * it does not open it again inside itself.
 */
function RunTranscriptScope({
  run,
  entries,
  children,
}: {
  run: EnrichedRun;
  entries: readonly PublicTranscriptEntry[];
  children: ReactNode;
}) {
  const words = useTranscriptWords("runs");
  const host = useNestedRunHost(run.spaceId, useLaunchedRunFacts(run, entries));
  return (
    <TranscriptTextContext value={words}>
      <NestedRunHostContext value={host}>
        <OpenRunScope runId={run.id}>{children}</OpenRunScope>
      </NestedRunHostContext>
    </TranscriptTextContext>
  );
}

/**
 * The run's Journal: its transcript ({@link TranscriptView}) under a toolbar that filters it by
 * kind and searches it, with its tools (copy, JSON export, follow the tail); a line opens in a
 * sheet, an action as {@link CallDetail} and any other entry as the API stores it, and its link
 * (`?entry=`, with `?action=` for one of the entry's actions) scrolls to it when followed.
 */
export function RunExecutionView({
  run,
  transcript,
  resultsAlone = false,
  headerActions,
  initialFilter,
}: {
  run: EnrichedRun;
  transcript: TranscriptReading;
  /** `launchedOnResultsAlone`. */
  resultsAlone?: boolean;
  headerActions?: ReactNode;
  initialFilter?: TranscriptFilter | undefined;
}) {
  const { t, i18n } = useTranslation(["agents", "common"]);
  const text = useTranscriptWords();
  const running = (ACTIVE_RUN_STATUSES as ReadonlySet<string>).has(run.status);
  const succeeded = run.status === "success";
  const entryParam = useUrlModal(ENTRY_PARAM, ENTRY_COMPANIONS);
  const actionId = useSearchParams()[0].get(ACTION_PARAM);
  const navigation = useNavigationType();
  // The entry whose detail the list itself opened: no reason to move the list.
  const [openedFromList, setOpenedFromList] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<string[]>(initialFilter ? [initialFilter] : []);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  // A link to an entry reads from that entry, not from the end.
  const [followTail, setFollowTail] = useState(running && !entryParam.value);
  const cardRef = useRef<HTMLDivElement>(null);
  const fillHeight = useFillHeight(cardRef);
  const { copied, copy } = useCopyToClipboard();
  const externalTool = useExternalToolFacts(run);

  const normalizedQuery = query.trim().toLocaleLowerCase(i18n.language);
  const items = useMemo(
    () =>
      transcriptItems(transcript.entries, transcript.live, { running, succeeded, resultsAlone }),
    [transcript.entries, transcript.live, running, succeeded, resultsAlone],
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
  const narrowed = filters.length > 0 || normalizedQuery.length > 0;
  const blocks = useMemo(() => transcriptBlocks(shown, { fold: !narrowed }), [shown, narrowed]);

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
  const reset = () => {
    setQuery("");
    setFilters([]);
  };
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

  const failed = transcript.status === "error";
  const whole = transcriptIsWhole(transcript.status);
  const loading = transcript.status === "loading" && transcript.entries.length === 0;
  let body: ReactNode;
  if (loading) body = <JournalRowsSkeleton />;
  else if (failed && transcript.entries.length === 0) {
    body = (
      <TranscriptReadError
        error={transcript.error}
        onRetry={transcript.retry}
        retrying={transcript.retrying}
        partial={false}
      />
    );
  } else if (items.length === 0) {
    body = (
      <div className="flex h-full items-center justify-center py-10">
        <EmptyState compact icon={ScrollText} message={t("log.empty")} />
      </div>
    );
  } else if (shown.length === 0) {
    body = (
      <div className="flex h-full items-center justify-center py-10">
        <EmptyState
          compact
          icon={SearchX}
          message={t("log.noMatches")}
          hint={t("log.noMatchesHint")}
        >
          <Button variant="ghost" size="sm" onClick={reset}>
            {t("common:toolbar.clearAll")}
          </Button>
        </EmptyState>
      </div>
    );
  } else {
    body = (
      <TranscriptView
        blocks={blocks}
        open={open}
        onOpenChange={(id, next) => setOpen((prev) => ({ ...prev, [id]: next }))}
        running={running}
        focusEntryId={entryParam.value}
        anchorEntryId={journalAnchor({ entry: entryParam.value, navigation, openedFromList })}
        followTail={followTail}
        onFollowTailChange={setFollowTail}
        itemActions={itemActions}
        externalTool={externalTool}
        aria-label={t("log.listLabel")}
        className="flex-1 py-2"
      />
    );
  }

  return (
    <RunTranscriptScope run={run} entries={transcript.entries}>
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
                  checked={followTail}
                  onCheckedChange={(checked) => setFollowTail(checked)}
                >
                  {t("log.autoScroll")}
                </DropdownMenuCheckboxItem>
              </PageActionsMenu>
            </div>
          }
        />

        {/* The Journal's own card: it ends where the page does, and its list scrolls inside it. */}
        <div
          ref={cardRef}
          className="bg-card relative flex min-w-0 flex-col overflow-hidden rounded-lg border"
          style={{ height: fillHeight }}
        >
          {failed && transcript.entries.length > 0 ? (
            <TranscriptReadError
              error={transcript.error}
              onRetry={transcript.retry}
              retrying={transcript.retrying}
              partial
            />
          ) : null}
          {body}
          {running && !followTail && shown.length > 0 && (
            <Button
              variant="secondary"
              size="sm"
              className="absolute right-3 bottom-3 shadow-md"
              onClick={() => setFollowTail(true)}
            >
              <ArrowDown />
              {t("log.jumpToLatest")}
            </Button>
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
