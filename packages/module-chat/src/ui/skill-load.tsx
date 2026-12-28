// SPDX-License-Identifier: Apache-2.0

/**
 * A skill the assistant read (its `SKILL.md`), drawn with the chip a user message draws for a
 * cited skill, in view under its activity group's line. The read serves the turn that made it and
 * pins nothing; an « Épingler » toggle pins the skill to the conversation and stays, pressed, once
 * it is pinned.
 */

import { useId } from "react";
import { PinIcon } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { cn } from "@appstrate/ui/cn";
import { SkillReadLine } from "@appstrate/ui/transcript/call-cards";
import type { ReadSkill } from "@appstrate/ui/transcript/call-outcome";
import type { ToolPhase } from "@appstrate/ui/transcript/tool-result";
import { effectiveSkills, exceedsBudget, pinIds, skillBudget } from "./chat-skills.ts";
import { useChatHost } from "./runtime-context.ts";
import { useChatCommands } from "./use-chat-commands.ts";
import { useConversationSkillsContext } from "./use-conversation-skills.ts";

/**
 * Pins the skill read to the conversation, or unpins it: a toggle offered once the server holds the
 * conversation, pressed while the skill is pinned, so the line keeps its shape either way. When the
 * skill's listed size would take the pins past their budget it stays focusable and says why it
 * cannot; an unlisted size pins.
 */
function PinToggle({ skill }: { skill: ReadSkill }) {
  const { t } = useChatHost();
  const conversation = useConversationSkillsContext();
  const catalogue = useChatCommands(!!conversation?.held);
  const reasonId = useId();
  if (!conversation?.held) return null;
  const { skills, setPin } = conversation;
  const pinned = skills.pins.some((pin) => pin.id === skill.packageId);
  const listed = catalogue.data?.skills ?? [];
  const budget = skillBudget(skills, effectiveSkills(pinIds(skills), []), listed);
  const bytes = listed.find((s) => s.id === skill.packageId)?.bytes ?? null;
  const overBudget = !pinned && exceedsBudget(budget, bytes);
  const reason = t("skills.budget.wouldExceed");
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid="skill-load-pin"
        aria-pressed={pinned}
        aria-label={t("skills.load.pinLabel", { name: skill.name })}
        aria-describedby={overBudget ? reasonId : undefined}
        title={overBudget ? reason : undefined}
        onClick={() => setPin(skill.packageId, !pinned)}
        className={cn(
          "h-5 gap-1 px-1 text-xs font-normal",
          pinned ? "text-foreground" : "text-muted-foreground",
        )}
      >
        <PinIcon className={cn("size-3", pinned && "fill-current")} aria-hidden="true" />
        {t(pinned ? "skills.load.pinned" : "skills.load.pin")}
      </Button>
      {overBudget && (
        <span id={reasonId} className="sr-only">
          {reason}
        </span>
      )}
    </>
  );
}

/** The chip of the skill a read loaded, its outcome read out as it lands. */
export function SkillLoad({ skill, phase }: { skill: ReadSkill; phase: ToolPhase }) {
  return (
    <SkillReadLine name={skill.name} phase={phase} live>
      {phase === "success" && <PinToggle skill={skill} />}
    </SkillReadLine>
  );
}
