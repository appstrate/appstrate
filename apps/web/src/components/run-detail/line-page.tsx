// SPDX-License-Identifier: Apache-2.0

import { useMemo, type ReactNode } from "react";
import { ChevronLeftIcon, ChevronRightIcon, ExternalLinkIcon, SearchX } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { ACTIVE_RUN_STATUSES, type EnrichedRun } from "@appstrate/shared-types";
import { cn } from "@appstrate/ui/cn";
import { ArtifactAction } from "@appstrate/ui/components/artifact";
import { CopyButton } from "@appstrate/ui/components/copy-button";
import { JsonView } from "@appstrate/ui/transcript/json-view";
import { handsOverCalls } from "@appstrate/ui/transcript/run-call";
import { toolCallText, transcriptItems, type TranscriptItem } from "@appstrate/ui/transcript/rows";
import type { TranscriptReading } from "@appstrate/ui/transcript/use-transcript";
import { IN_PLACE, useTraceLink } from "../../hooks/use-run-page-href";
import { useTranscriptWords } from "../../hooks/use-run-transcript";
import { formatDuration } from "../../lib/format-duration";
import { TextSkeleton } from "../loading-skeletons";
import { EmptyState } from "../page-states";
import {
  PANEL_TEXT_CLASS,
  PanelPage,
  PanelPageTitle,
  type PanelNav,
} from "../side-panel/panel-page";
import { TranscriptReadError } from "../transcript-read-error";
import { RunActionDetail } from "./run-action-detail";

/** The ids of the calls of `items`. */
const callIds = (items: readonly TranscriptItem[]): string[] =>
  items.flatMap((item) => (item.kind === "tool" ? [item.id] : []));

/** « 9 / 31 »: from a call to the one before or after it. An arrow with nowhere to go keeps the focus. */
function CallSteps({
  ids,
  shown,
  onTurn,
}: {
  ids: readonly string[];
  shown: string;
  onTurn: (id: string) => void;
}) {
  const { t } = useTranslation("agents");
  const at = ids.indexOf(shown);
  if (at === -1 || ids.length < 2) return null;
  const step = (icon: typeof ChevronLeftIcon, label: string, to: string | undefined) => (
    <ArtifactAction
      icon={icon}
      label={label}
      className="aria-disabled:opacity-50"
      aria-disabled={to === undefined || undefined}
      onClick={() => to !== undefined && onTurn(to)}
    />
  );
  return (
    <div
      role="group"
      aria-label={t("log.callPosition", { at: at + 1, total: ids.length })}
      className="text-muted-foreground flex items-center text-xs"
    >
      {step(ChevronLeftIcon, t("log.previousCall"), ids[at - 1])}
      <span className="px-1 whitespace-nowrap tabular-nums" aria-hidden>
        {at + 1} / {ids.length}
      </span>
      {step(ChevronRightIcon, t("log.nextCall"), ids[at + 1])}
    </div>
  );
}

/** A line of a transcript: an action, what it was given and answered, else what is stored of it. */
export function LinePage({
  nav,
  item,
  run,
  facts,
  actions,
  turn,
  entry,
  link,
  children,
}: {
  nav: PanelNav;
  item: TranscriptItem;
  /** The run it is a line of. */
  run: Pick<EnrichedRun, "id" | "spaceId">;
  /** What places it, before its duration; one still to be known is left out. */
  facts: readonly (string | null | undefined)[];
  actions?: ReactNode;
  /** A call leads to the others of `among`. */
  turn?: { among: readonly string[]; onTurn: (id: string) => void } | undefined;
  /** Copied from here. */
  entry?: PublicTranscriptEntry | undefined;
  /** Its address in the Trace of its run, copied beside the entry. */
  link?: string | undefined;
  /** Over what it was given. */
  children?: ReactNode;
}) {
  const { t } = useTranslation("agents");
  const words = useTranscriptWords();
  const action = item.kind === "tool" ? item : undefined;
  const duration = action?.response?.duration_ms;
  const named = action && toolCallText(action, words.t);
  return (
    <PanelPage
      nav={nav}
      subject={item.id}
      actions={
        <>
          {actions}
          {action && turn ? (
            <CallSteps ids={turn.among} shown={item.id} onTurn={turn.onTurn} />
          ) : null}
        </>
      }
    >
      <PanelPageTitle
        title={
          named ? [named.label, named.idText].filter(Boolean).join(" · ") : t("log.inspectorTitle")
        }
      >
        {[...facts, duration === undefined ? null : formatDuration(duration)]
          .filter(Boolean)
          .join(" · ")}
      </PanelPageTitle>
      <div className={cn(PANEL_TEXT_CLASS, "flex flex-col gap-4 p-4")}>
        {children}
        {entry && (
          <div className="flex flex-wrap items-center gap-2">
            <CopyButton
              variant="text"
              label={t("log.copyEntry")}
              value={JSON.stringify(entry, null, 2)}
            />
            {link && (
              <CopyButton
                variant="text"
                label={t("log.copyLink")}
                getValue={() => window.location.origin + link}
              />
            )}
          </div>
        )}
        {action ? (
          <RunActionDetail run={run} action={action} />
        ) : (
          entry && <JsonView value={entry} />
        )}
      </div>
    </PanelPage>
  );
}

/**
 * The page of line `id` of a run's transcript. `turn`: over the Trace, it is copied from there and a
 * call leads to the others (`among` these alone); else, from the Journal, it leads to its line there.
 */
export function RunLinePage({
  nav,
  run,
  title,
  transcript,
  id,
  turn,
}: {
  nav: PanelNav;
  run: EnrichedRun;
  /** The run's own. */
  title: string;
  transcript: TranscriptReading;
  id: string;
  turn?: { among: readonly string[] | undefined; onTurn: (id: string) => void } | undefined;
}) {
  const { t } = useTranslation("agents");
  const trace = useTraceLink();
  const { entries, live, status } = transcript;
  const running = (ACTIVE_RUN_STATUSES as ReadonlySet<string>).has(run.status);
  const handsOver = handsOverCalls(run);
  const items = useMemo(
    () => transcriptItems(entries, live, { running, handsOver }),
    [entries, live, running, handsOver],
  );
  const item = items.find((each) => each.id === id);
  if (!item) {
    return (
      <PanelPage nav={nav}>
        <div className="p-4">
          {status === "loading" ? (
            <TextSkeleton lines={3} />
          ) : status === "error" ? (
            <TranscriptReadError
              error={transcript.error}
              onRetry={transcript.retry}
              retrying={transcript.retrying}
              partial={entries.length > 0}
            />
          ) : (
            <EmptyState compact icon={SearchX} message={t("log.noMatches")} />
          )}
        </div>
      </PanelPage>
    );
  }
  const href = trace(run, item);
  return (
    <LinePage
      nav={nav}
      item={item}
      run={run}
      facts={[title]}
      {...(turn
        ? {
            turn: { among: turn.among ?? callIds(items), onTurn: turn.onTurn },
            entry: entries.find((each) => each.id === item.entryId),
            link: href,
          }
        : {
            actions: href && (
              <ArtifactAction
                icon={ExternalLinkIcon}
                label={t("run.viewInTrace")}
                render={<Link to={href} state={IN_PLACE} />}
              />
            ),
          })}
    />
  );
}
