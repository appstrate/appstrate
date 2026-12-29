// SPDX-License-Identifier: Apache-2.0

import { memo, useCallback, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Check, Copy, Download, SearchX } from "lucide-react";
import { cn } from "@appstrate/ui/cn";
import { Button } from "@appstrate/ui/components/button";
import { DropdownMenuCheckboxItem, DropdownMenuItem } from "@appstrate/ui/components/dropdown-menu";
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
import { TranscriptMarkdownContext } from "@appstrate/ui/transcript/transcript-markdown";
import { TranscriptBlocks } from "@appstrate/ui/transcript/transcript-view";
import { useCopyToClipboard } from "@appstrate/ui/use-copy-to-clipboard";
import { useTranscriptWords } from "../../hooks/use-run-transcript";
import { triggerBlobDownload } from "../../lib/blob-download";
import { lineIds, type TraceExport } from "../../lib/run-trace";
import { createThreadScroll, threadPartId, type ThreadStart } from "../../lib/thread-scroll";
import { ListToolbar, type FilterSpec } from "../list-toolbar";
import { PageActionsMenu } from "../page-actions-menu";
import { EmptyState } from "../page-states";
import { ThreadScroller } from "../run-thread/thread-scroller";
import { PanelColumns } from "../side-panel/panel-columns";
import { usePanelWide } from "../side-panel/panel-frame";
import { traceMarkdown } from "../transcript-markdown";

/** The lines of one run, or of one reply of a conversation. */
export interface TraceGroup {
  id: string;
  items: readonly TranscriptItem[];
  running: boolean;
  /** Over its lines, where several stand one under the other. */
  heading?: ReactNode;
}

/** A group's lines, left as they are while another group's change: a conversation has hundreds. */
const GroupLines = memo(TranscriptBlocks);

/**
 * All that was recorded, each entry on its own line, under what searches, filters, copies and exports
 * it: a run's Trace, a conversation's. Pressed anywhere, a line opens: at the right where the panel is
 * wide, else as a page. It fills its tab of a side panel and scrolls inside.
 */
export function TraceView({
  groups,
  opensOn,
  filter,
  focus,
  over,
  lead,
  leadLine,
  notice,
  empty,
  exported,
  onOpenLine,
  renderLine,
  trailing,
  externalTool,
  runLine,
}: {
  groups: readonly TraceGroup[];
  /** The group it opens on, and where in it. */
  opensOn: { id: string; start: ThreadStart };
  /** The filter it opens on. */
  filter?: TranscriptFilter | undefined;
  /** The line it opens on, marked; a run it launched, unfolded. */
  focus?: TranscriptItem | undefined;
  /** The line opened, at the right or over it, then the one gone back from: it is marked, in view. */
  over: string | null;
  /** Over every line, until a search or a filter keeps some; given the id of the marked one. */
  lead?: ((marked: string | null) => ReactNode) | undefined;
  /** The line `lead` holds, by its id. */
  leadLine?: string | undefined;
  /** Over the lines, whatever is searched. */
  notice?: ReactNode;
  /** In the place of the lines, while there is none. */
  empty?: ReactNode;
  /** The file it is exported as; `null` while it is not read whole, which copying waits for too. */
  exported: (() => TraceExport) | null;
  /** Opens a line, `among` those a search or a filter keeps. */
  onOpenLine: (item: TranscriptItem, among: string[] | undefined) => void;
  /** What line `id` holds, at the right, leading to the others `among` them. */
  renderLine: (id: string, among: string[] | undefined) => ReactNode;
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

  const wide = usePanelWide();
  const [left, setLeft] = useState(over);
  const marked = left ?? focus?.id ?? null;

  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<string[]>(filter ? [filter] : []);
  /** The launched runs the reader unfolded or folded. */
  const [chosen, setChosen] = useState<Record<string, boolean>>({});
  const choose = useCallback(
    (id: string, next: boolean) => setChosen((prev) => ({ ...prev, [id]: next })),
    [],
  );

  const focusId = focus?.id;
  const open = useMemo(
    () => (focusId === undefined ? chosen : { [focusId]: true, ...chosen }),
    [focusId, chosen],
  );

  const reset = () => {
    setQuery("");
    setFilters([]);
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
  if (over !== null && over !== left) {
    setLeft(over);
    // Asked for from elsewhere, it is hidden by no search.
    if (!everything && !shown.some(({ id }) => id === over)) reset();
  }
  /** Read at the right until the reader opens one: the first of where the Trace opens. */
  const first = () =>
    everything && leadLine !== undefined
      ? leadLine
      : lineIds((kept.find(({ id }) => id === opensOn.id) ?? kept[0])?.items ?? [])[0];
  const active = marked ?? (wide ? (first() ?? null) : null);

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
  const among = useMemo(() => (everything ? undefined : lineIds(shown)), [everything, shown]);
  const openLine = useCallback(
    (item: TranscriptItem) => onOpenLine(item, among),
    [onOpenLine, among],
  );
  const lineEnd = useCallback(
    (item: TranscriptItem) => (
      <>
        {item.kind === "tool" && trailing?.(item)}
        {foundInside(item, { query: normalizedQuery, locale: i18n.language, t: words.t }) && (
          <span className="shrink-0 text-xs">{t("log.foundInside")}</span>
        )}
      </>
    ),
    [trailing, normalizedQuery, i18n.language, words, t],
  );
  const slots = useMemo((): TranscriptSlots => ({ run: runLine }), [runLine]);
  const grows = kept.some(({ running }) => running);

  return (
    <PanelColumns label={t("log.lineDetail")} detail={active !== null && renderLine(active, among)}>
      <div className="shrink-0 px-4 pt-4">
        <ListToolbar
          search={{ value: query, onChange: setQuery, placeholder: t("log.search") }}
          filters={filterSpecs}
          onReset={reset}
          actions={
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
          {everything && lead?.(active)}
          <TranscriptMarkdownContext value={traceMarkdown}>
            {kept.map(({ id, items, running, heading }, index) => (
              <div
                key={id}
                {...(heading ? { id: threadPartId(id), tabIndex: -1 } : {})}
                className={cn("outline-none", index > 0 && "mt-5 border-t")}
              >
                {heading}
                <GroupLines
                  blocks={items}
                  open={open}
                  onOpenChange={choose}
                  running={running}
                  focusItemId={active}
                  onOpenItem={openLine}
                  trailing={lineEnd}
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
    </PanelColumns>
  );
}
