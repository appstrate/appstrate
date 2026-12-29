// SPDX-License-Identifier: Apache-2.0

import { memo, useCallback, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  Check,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  Download,
  PanelRightOpen,
  SearchX,
} from "lucide-react";
import { cn } from "@appstrate/ui/cn";
import { Button } from "@appstrate/ui/components/button";
import { DropdownMenuCheckboxItem, DropdownMenuItem } from "@appstrate/ui/components/dropdown-menu";
import { isRunCall } from "@appstrate/ui/transcript/run-call";
import {
  filterTranscriptItems,
  foundInside,
  transcriptAsText,
  TRANSCRIPT_FILTERS,
  type ToolCallItem,
  type TranscriptFilter,
  type TranscriptItem,
} from "@appstrate/ui/transcript/rows";
import type { BlockRendering, TranscriptSlots } from "@appstrate/ui/transcript/transcript-blocks";
import {
  TRACE_PROSE_CLASS,
  TranscriptMarkdownContext,
} from "@appstrate/ui/transcript/transcript-markdown";
import { ToolCallLine } from "@appstrate/ui/transcript/tool-call-line";
import { TranscriptBlocks } from "@appstrate/ui/transcript/transcript-view";
import { useCopyToClipboard } from "@appstrate/ui/use-copy-to-clipboard";
import { useTranscriptWords } from "../../hooks/use-run-transcript";
import { triggerBlobDownload } from "../../lib/blob-download";
import { callIds, type TraceExport } from "../../lib/run-trace";
import { createThreadScroll, threadPartId, type ThreadStart } from "../../lib/thread-scroll";
import { TOOLBAR_PHONE_ICON, TOOLBAR_PHONE_LABEL } from "../../lib/toolbar-button";
import { HeaderActionButton } from "../header-action-button";
import { ListToolbar, type FilterSpec } from "../list-toolbar";
import { PageActionsMenu } from "../page-actions-menu";
import { EmptyState } from "../page-states";
import { ThreadScroller } from "../run-thread/thread-scroller";
import { markdownIn } from "../transcript-markdown";

const traceMarkdown = markdownIn(TRACE_PROSE_CLASS);

/** What `chosen` holds the {@link TraceLead} by, which is no line. */
const LEAD = "lead";

/** A line that opens as a page: a call, unless its line is a run or the frame of an external tool. */
const opensAsPage = (item: TranscriptItem) =>
  item.kind === "tool" && !item.client && !isRunCall(item);
/** A line with a text to unfold. */
const unfolds = (item: TranscriptItem) =>
  item.kind === "reasoning" || (item.kind === "message" && item.role !== "assistant");

/** The lines of one run, or of one reply of a conversation. */
export interface TraceGroup {
  id: string;
  items: readonly TranscriptItem[];
  running: boolean;
  /** Over its lines, where several stand one under the other. */
  heading?: ReactNode;
}

/** What stands over every line, until a search or a filter keeps some. */
export interface TraceLead {
  /** It holds a text that « Unfold all » unfolds with theirs. */
  unfolds: boolean;
  draw: (fold: { open: boolean; onOpenChange: (open: boolean) => void }) => ReactNode;
}

/** A group's lines, left as they are while another group's change: a conversation has hundreds. */
const GroupLines = memo(function GroupLines({
  items,
  opens,
  chosen,
  ...rendering
}: Omit<BlockRendering, "open"> & {
  items: readonly TranscriptItem[];
  /** Whether a line is open, `chosen` aside. */
  opens: (item: TranscriptItem) => boolean;
  chosen: Readonly<Record<string, boolean>>;
}) {
  const open = { ...Object.fromEntries(items.map((item) => [item.id, opens(item)])), ...chosen };
  return <TranscriptBlocks blocks={items} open={open} {...rendering} />;
});

/**
 * All that was recorded, each entry on its own line, under what searches, filters, copies and exports
 * it: a run's Trace, a conversation's. A text unfolds under its line, a call opens as a page. It fills
 * its tab of a side panel and scrolls inside.
 */
export function TraceView({
  groups,
  opensOn,
  filter,
  focus,
  over,
  lead,
  notice,
  empty,
  exported,
  onOpenLine,
  trailing,
  externalTool,
  runLine,
}: {
  groups: readonly TraceGroup[];
  /** The group it opens on, and where in it. */
  opensOn: { id: string; start: ThreadStart };
  /** The filter it opens on. */
  filter?: TranscriptFilter | undefined;
  /** The line it opens on, marked, its text unfolded. */
  focus?: TranscriptItem | undefined;
  /** The line whose page is open over it: once back, the reader finds it marked, in view. */
  over: string | null;
  lead?: TraceLead | undefined;
  /** Over the lines, whatever is searched. */
  notice?: ReactNode;
  /** In the place of the lines, while there is none. */
  empty?: ReactNode;
  /** The file it is exported as; `null` while it is not read whole, which copying waits for too. */
  exported: (() => TraceExport) | null;
  /** Opens the page of a line, by its id; its calls are `among` those a search or a filter keeps. */
  onOpenLine: (id: string, among: string[] | undefined) => void;
  /** On a call's line, before its duration. */
  trailing?: ((item: ToolCallItem) => ReactNode) | undefined;
  externalTool?: BlockRendering["externalTool"];
  /** A launch's line. Default: the run it launched, which unfolds. */
  runLine?: TranscriptSlots["run"];
}) {
  const { t, i18n } = useTranslation(["agents", "common"]);
  const words = useTranscriptWords();
  const { copied, copy } = useCopyToClipboard();
  const [scroll] = useState(createThreadScroll);
  const followed = useSyncExternalStore(scroll.subscribe, scroll.isFollowing, scroll.isFollowing);

  const [left, setLeft] = useState(over);
  if (over !== null && over !== left) setLeft(over);
  const marked = left ?? focus?.id ?? null;

  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<string[]>(filter ? [filter] : []);
  /** What « Unfold all » or « Fold all » last did, until a search opens what it finds. */
  const [all, setAll] = useState<boolean | null>(null);
  /** What the reader opened or closed since: a line closed before a search is open once found. */
  const [chosen, setChosen] = useState<Record<string, boolean>>({});
  const choose = useCallback(
    (id: string, next: boolean) => setChosen((prev) => ({ ...prev, [id]: next })),
    [],
  );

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
  const everything = normalizedQuery === "" && filters.length === 0;
  const kept = useMemo(
    () =>
      groups.flatMap((group) => {
        const items = everything
          ? group.items
          : filterTranscriptItems(group.items, {
              filters: filters as TranscriptFilter[],
              query: normalizedQuery,
              locale: i18n.language,
              t: words.t,
            });
        return items.length > 0 ? [{ ...group, items }] : [];
      }),
    [groups, everything, filters, normalizedQuery, i18n.language, words],
  );
  const shown = useMemo(() => kept.flatMap(({ items }) => items), [kept]);

  const found = useCallback(
    (item: TranscriptItem) =>
      normalizedQuery !== "" &&
      foundInside(item, { query: normalizedQuery, locale: i18n.language, t: words.t }),
    [normalizedQuery, i18n.language, words],
  );
  const opens = useCallback(
    (item: TranscriptItem) => {
      // A run it launched is read once open: only its reader, or the address, opens it.
      if (item.kind === "tool" && isRunCall(item)) return item === focus && all !== false;
      if (all !== null) return all;
      // What the run was sent; a reply's heading says what it answers.
      const received = item.kind === "message" && item.role === "user" && !item.toAssistant;
      return item === focus || received || found(item);
    },
    [focus, all, found],
  );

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
    if (!exported) return;
    const { filename, content } = exported();
    const json = `${JSON.stringify(content, null, 2)}\n`;
    triggerBlobDownload(json, filename);
  };
  const among = useMemo(() => (everything ? undefined : callIds(shown)), [everything, shown]);
  const openLine = useCallback((id: string) => onOpenLine(id, among), [onOpenLine, among]);
  const itemActions = useCallback(
    (item: TranscriptItem) =>
      item.entryId && !opensAsPage(item) ? (
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t("log.details")}
          onClick={() => openLine(item.id)}
        >
          <PanelRightOpen />
        </Button>
      ) : null,
    [openLine, t],
  );
  const slots = useMemo(
    (): TranscriptSlots => ({
      toolLine: (props) => (
        <ToolCallLine
          {...props}
          inList
          onOpen={() => openLine(props.item.id)}
          trailing={
            <>
              {trailing?.(props.item)}
              {found(props.item) ? (
                <span className="shrink-0 text-xs">{t("log.foundInside")}</span>
              ) : null}
            </>
          }
        />
      ),
      run: runLine,
    }),
    [openLine, trailing, found, runLine, t],
  );
  const FoldIcon = all ? ChevronsDownUp : ChevronsUpDown;
  const grows = kept.some(({ running }) => running);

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
                disabled={!(everything && lead?.unfolds) && !shown.some(unfolds)}
                onClick={toggleAll}
              >
                <FoldIcon />
                <span className={TOOLBAR_PHONE_LABEL}>
                  {t(all ? "log.collapseAll" : "log.expandAll")}
                </span>
              </HeaderActionButton>
              <PageActionsMenu>
                <DropdownMenuItem
                  disabled={!exported}
                  onClick={() => void copy(transcriptAsText(shown, words.t))}
                >
                  {copied ? <Check /> : <Copy />}
                  {copied ? t("common:btn.copied") : t("log.copyTranscript")}
                </DropdownMenuItem>
                <DropdownMenuItem disabled={!exported} onClick={exportJson}>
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

      <ThreadScroller
        runId={opensOn.id}
        scroll={scroll}
        itemId={marked}
        inPanel
        start={opensOn.start}
        grows={grows}
      >
        {notice}
        <div>
          {everything &&
            lead?.draw({
              open: chosen[LEAD] ?? all ?? false,
              onOpenChange: (next) => choose(LEAD, next),
            })}
          <TranscriptMarkdownContext value={traceMarkdown}>
            {kept.map(({ id, items, running, heading }, index) => (
              <div
                key={id}
                {...(heading ? { id: threadPartId(id), tabIndex: -1 } : {})}
                className={cn("outline-none", index > 0 && "mt-5 border-t")}
              >
                {heading}
                <GroupLines
                  items={items}
                  opens={opens}
                  chosen={chosen}
                  onOpenChange={choose}
                  running={running}
                  focusItemId={marked}
                  itemActions={itemActions}
                  externalTool={externalTool}
                  slots={slots}
                />
              </div>
            ))}
          </TranscriptMarkdownContext>
          {shown.length > 0 ? null : groups.some(({ items }) => items.length > 0) ? (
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
          ) : (
            empty
          )}
        </div>
      </ThreadScroller>
    </div>
  );
}
