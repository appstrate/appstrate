// SPDX-License-Identifier: Apache-2.0

/**
 * What a call keeps in view under its activity's line, whatever the fold (the renderer's `breakout`
 * slot), drawn alike wherever its transcript is: the package it created, the skill it read, the
 * memory it wrote. One line each; what acts on it is its host's, given as children.
 */

import type { ReactNode, Ref } from "react";
import { ArrowUpRightIcon, BrainIcon } from "lucide-react";
import { ReferenceChip } from "../components/reference-chip.tsx";
import { ActivityId, ActivityLabel, ActivityLine } from "./activity-line.tsx";
import { memoryTitle } from "./memory-title.ts";
import type { MemoryWrite } from "./memory-write.ts";
import { skillLoadState, type SkillLoadState } from "./skill-read.ts";
import type { ToolPhase } from "./tool-result.ts";
import { useTranscriptText } from "./transcript-text.ts";

/** The way to a package a call created. */
export function CreatedPackageLine({ packageId, href }: { packageId: string; href: string }) {
  const { t } = useTranscriptText();
  return (
    <ActivityLine lead={<ArrowUpRightIcon aria-hidden className="text-primary" />}>
      <a
        href={href}
        className="text-primary flex min-w-0 items-center gap-1.5 font-medium hover:underline"
      >
        {t("tool.packageCreated.open")}
        <ActivityId>{packageId}</ActivityId>
      </a>
    </ActivityLine>
  );
}

const CHIP_CLASS: Record<SkillLoadState, string | undefined> = {
  running: "motion-safe:animate-pulse",
  read: undefined,
  error: "text-muted-foreground border-dashed bg-transparent",
};

/**
 * A skill a call read, on the chip a message cites it with. A failed read is a muted chip: its error
 * is written for the model, never shown.
 */
export function SkillReadLine({
  name,
  phase,
  said,
  live = false,
  children,
}: {
  name: string;
  phase: ToolPhase;
  /** What a screen reader is told of it, in a sentence. */
  said: string;
  /** The outcome is read out when it lands. */
  live?: boolean;
  children?: ReactNode;
}) {
  const { t } = useTranscriptText();
  const state = skillLoadState(phase);
  return (
    <div data-testid="skill-load" data-phase={phase} data-state={state} className="my-1 text-sm">
      <span className="flex flex-wrap items-center gap-1.5">
        <ReferenceChip type="skill" label={name} className={CHIP_CLASS[state]} />
        {state === "error" && (
          <span
            aria-hidden="true"
            data-testid="skill-load-state"
            className="text-muted-foreground text-xs"
          >
            {t("skills.load.error")}
          </span>
        )}
        {children}
      </span>
      {/* Present from the start, or its first words would not be read out. */}
      <span
        aria-live={live ? "polite" : undefined}
        data-testid="skill-load-live"
        className="sr-only"
      >
        {said}
      </span>
    </div>
  );
}

const MEMORY_KEY = {
  written: "memory.written",
  changed: "memory.changed",
  deleted: "memory.deleted",
} as const;

/** What a call keeps, changed or erased in a memory. */
export function MemoryLine({
  memory: { key, action, text },
  ref,
  children,
}: {
  memory: Pick<MemoryWrite, "key" | "action" | "text">;
  /** What the line says, which takes the focus of a control that goes away. */
  ref?: Ref<HTMLSpanElement>;
  children?: ReactNode;
}) {
  const { t } = useTranscriptText();
  const line = text?.replace(/\s+/g, " ").trim();
  const said = [key && memoryTitle(key, t), line].filter(Boolean).join(" · ");
  return (
    <ActivityLine lead={<BrainIcon aria-hidden />}>
      <span ref={ref} tabIndex={-1} title={line || undefined} className="flex min-w-0 outline-none">
        <ActivityLabel>
          {said ? `${t(MEMORY_KEY[action])} · ${said}` : t(MEMORY_KEY[action])}
        </ActivityLabel>
      </span>
      {children}
    </ActivityLine>
  );
}
