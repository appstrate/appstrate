// SPDX-License-Identifier: Apache-2.0

/**
 * What the assistant did between two texts, on one line (`activityGroupOf`): a disclosure, folded,
 * from one call on. While it ends the running message it is open, its steps appearing one by one,
 * when the reader follows the turn's activity (`activity-auto-open-store.ts`, off by default), and
 * folds once the turn moves past it; the reader's own click takes the fold for good. Opened, its
 * calls are lines under a rail, each opening its call in the context panel (`ToolStep`). A call
 * the context panel reveals (`reveal-tool-call.ts`) opens its group: a folded one does not mount
 * its steps. A group of reasoning alone that says nothing past its first line is that line, with
 * nothing to open, from its first chunk: it becomes a disclosure once its text says more, never
 * the other way.
 *
 * Ending the running message, the line holds the turn's one status region (spark, step in
 * progress, clock); settled, it counts its calls (« 1 consultation », « 2 actions »), failures
 * in words after them (« · 1 erreur », no cross: the failed steps inside carry it), or reads its
 * reasoning's first line. It leads with the spark while it runs and with nothing once settled, its
 * label then on the text column's edge: the line's words say what it is. Its steps keep their
 * icons.
 *
 * `children` is rendered in two places: as steps under the rail, and as the breakout that stays in
 * view whatever the fold (`activity-mode.ts`: a connect card, a launched run, a created package's
 * link). The breakout keeps its position in the tree for the group's whole life, so it never
 * remounts.
 */

import * as React from "react";
import { useAuiState } from "@assistant-ui/react";
import type { PresentationSubject } from "@appstrate/core/mcp-presentation";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@appstrate/ui/components/collapsible";
import { useChatHost, type ChatTranslate } from "./runtime-context.ts";
import { SubjectStack } from "./subject-glyph.tsx";
import { activityCounts } from "@appstrate/ui/transcript/rows";
import { callsAt, isStampedLookup, type GroupablePart } from "./conversation-tools.ts";
import { ThinkingStatus } from "./reasoning.tsx";
import { useTurnClock } from "./use-turn-clock.ts";
import { isCallInProgress, reasoningTitleAt, showStep } from "./turn-status.ts";
import { reasoningSaysMore, reasoningTitle } from "@appstrate/ui/transcript/reasoning-title";
import { deriveToolPhase } from "@appstrate/ui/transcript/tool-result";
import type { StoredResults } from "./use-call-presentation.ts";
import { presentationSubject } from "@appstrate/ui/transcript/tool-presentation";
import { forgetRevealedToolCalls, useRevealedToolCalls } from "./reveal-tool-call.ts";
import { useActivityAutoOpenEnabled } from "./activity-auto-open-store.ts";
import {
  ACTIVITY_BLOCK_CLASS,
  ACTIVITY_CONTENT_CLASS,
  ActivityChevron,
  ActivityId,
  ActivityLabel,
  ActivityLine,
  ActivityRail,
  ActivityTrigger,
} from "@appstrate/ui/transcript/activity-line";
import { ActivityModeContext, type ActivityMode } from "./activity-mode.ts";

/** A thread part as the header reads it. */
type StepPart = GroupablePart & {
  readonly toolName?: string;
  readonly args?: unknown;
  readonly text?: string;
};

interface StepMessage {
  readonly status?: { readonly type: string };
  readonly parts: readonly unknown[];
}

/** What the group's line reads off its parts. */
interface GroupFacts {
  readonly ids: readonly string[];
  readonly lookups: number;
  readonly failed: number;
  /** Each run of consecutive reasoning parts is one step. */
  readonly reasoningRuns: number;
  /** The group ends the running message. */
  readonly running: boolean;
  /** The step in progress while running. */
  readonly step?: { label: string; idText?: string };
  /** A group of reasoning alone: its first line, and whether its text says more. */
  readonly title: string;
  readonly saysMore: boolean;
}

function groupFacts(
  message: StepMessage,
  indices: readonly number[],
  stored: StoredResults,
  t: ChatTranslate,
): GroupFacts {
  const parts = message.parts as readonly StepPart[];
  const lastIndex = indices[indices.length - 1];
  const running = message.status?.type === "running" && parts.length - 1 === lastIndex;
  const calls = callsAt(parts, indices);
  let reasoningRuns = 0;
  let inRun = false;
  for (const i of indices) {
    const reasoning = parts[i]?.type === "reasoning";
    if (reasoning && !inRun) reasoningRuns += 1;
    inRun = reasoning;
  }
  // Read while it runs too: a reasoning that says nothing past its first line is a plain line from
  // its first chunk, never a disclosure that turns into one once settled.
  const reasoningAlone = calls.length === 0;
  return {
    ids: calls.map((part) => part.toolCallId ?? ""),
    lookups: calls.filter(isStampedLookup).length,
    failed: calls.filter((part) => deriveToolPhase(part) === "error").length,
    reasoningRuns,
    running,
    step: running ? stepInProgress(parts[lastIndex ?? -1], stored, t) : undefined,
    title: reasoningAlone ? reasoningTitleAt(parts, indices) : "",
    saysMore:
      reasoningAlone &&
      reasoningSaysMore(
        indices
          .map((i) => (parts[i]?.type === "reasoning" ? (parts[i]?.text ?? "") : ""))
          .join("\n"),
      ),
  };
}

const BREAKOUT_MODE: ActivityMode = { mode: "breakout", solo: false };

export function ActivityGroup({
  indices,
  stored,
  children,
}: {
  indices: readonly number[];
  stored: StoredResults;
  children: React.ReactNode;
}) {
  const { t } = useChatHost();
  // One walk per store update, serialized: a string changes only when a fact does, where a fresh
  // object would re-render the group on every chunk.
  const factsKey = useAuiState((s) => JSON.stringify(groupFacts(s.message, indices, stored, t)));
  const facts = React.useMemo(() => JSON.parse(factsKey) as GroupFacts, [factsKey]);
  const { ids: callIds, lookups, failed, reasoningRuns, running, title } = facts;
  const calls = callIds.length;
  const stepLabel = facts.step?.label ?? "";
  const subjects = React.useMemo(
    () =>
      callIds.flatMap((id): PresentationSubject[] => {
        const subject = presentationSubject(stored.get(id)?.presentation);
        return subject ? [subject] : [];
      }),
    [callIds, stored],
  );
  const { opened } = useRevealedToolCalls();
  const revealed = callIds.some((id) => opened.has(id));
  // The reader's click takes the fold; until then it follows the turn when they chose to.
  const autoOpen = useActivityAutoOpenEnabled();
  const [readerOpen, setReaderOpen] = React.useState<boolean | null>(null);
  const clock = useTurnClock(running);
  const onOpenChange = (open: boolean) => {
    setReaderOpen(open);
    if (!open) forgetRevealedToolCalls(callIds);
  };

  // A lone reasoning opens straight on its text, the line naming it; calls always open on a rail.
  const solo = calls === 0 && reasoningRuns === 1;
  const stepMode = React.useMemo((): ActivityMode => ({ mode: "step", solo }), [solo]);
  const actions = calls - lookups;
  const lead = running ? <ThinkingStatus label={stepLabel} /> : null;
  const steps = <ActivityModeContext value={stepMode}>{children}</ActivityModeContext>;

  const line =
    calls === 0 && !facts.saysMore ? (
      // Reasoning that says nothing past its title, so far: the disclosure's line without its
      // trigger. It turns into the disclosure once its text says more, never back.
      <ActivityLine lead={lead}>
        {running ? (
          <>
            <ActivityLabel active>{stepLabel}</ActivityLabel>
            {clock ? (
              <span aria-hidden className="shrink-0 tabular-nums">
                {clock}
              </span>
            ) : null}
          </>
        ) : (
          <ActivityLabel>{title || t("reasoning.done")}</ActivityLabel>
        )}
      </ActivityLine>
    ) : (
      <Collapsible
        open={(readerOpen ?? (autoOpen && running)) || revealed}
        onOpenChange={onOpenChange}
      >
        {/* The spark is a sibling of the trigger: a live region inside a button is not exposed. */}
        <ActivityLine lead={lead}>
          <CollapsibleTrigger render={<ActivityTrigger />}>
            {running ? (
              <>
                <ActivityLabel active>{stepLabel}</ActivityLabel>
                {facts.step?.idText ? <ActivityId>{facts.step.idText}</ActivityId> : null}
              </>
            ) : calls === 0 ? (
              <ActivityLabel>{title || t("reasoning.done")}</ActivityLabel>
            ) : (
              <span className="shrink-0">{activityCounts(t, { lookups, actions })}</span>
            )}
            {/* Failures counted in words: the cross marks each failed call, inside. */}
            {failed > 0 ? (
              <span className="shrink-0">· {t("tool.reads.failed", { count: failed })}</span>
            ) : null}
            {/* Ticking every second: out of the line's accessible name. */}
            {running && clock ? (
              <span aria-hidden className="shrink-0 tabular-nums">
                {clock}
              </span>
            ) : null}
            {!running && calls > 0 ? <SubjectStack subjects={subjects} /> : null}
            <ActivityChevron />
          </CollapsibleTrigger>
        </ActivityLine>
        <CollapsibleContent className={ACTIVITY_CONTENT_CLASS}>
          {solo ? steps : <ActivityRail>{steps}</ActivityRail>}
        </CollapsibleContent>
      </Collapsible>
    );

  // The line first, the breakout second: whatever the line becomes, the breakout keeps its place.
  return (
    <div className={ACTIVITY_BLOCK_CLASS}>
      {line}
      <ActivityModeContext value={BREAKOUT_MODE}>{children}</ActivityModeContext>
    </div>
  );
}

/**
 * What the running turn is on, read off the group's last part: the reasoning it writes (its first
 * line once written), the call in progress, or the model thinking after a call's result.
 */
function stepInProgress(
  part: StepPart | undefined,
  stored: StoredResults,
  t: ChatTranslate,
): { label: string; idText?: string } {
  if (part?.type === "reasoning") {
    // Its first line once that line is whole: a label that grows word by word pushes the clock.
    const text = (part.text ?? "").trimStart();
    return { label: (text.includes("\n") && reasoningTitle(text)) || t("reasoning.running") };
  }
  if (part?.type === "tool-call" && isCallInProgress(part)) {
    const presentation = part.toolCallId ? stored.get(part.toolCallId)?.presentation : undefined;
    return showStep(part, presentation, t);
  }
  return { label: t("reasoning.running") };
}
