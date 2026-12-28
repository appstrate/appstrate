// SPDX-License-Identifier: Apache-2.0

/** What a call of a run keeps in view under its activity's line: read there, with nothing to act on. */

import type { ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { platformOwnName } from "@appstrate/core/integration";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import { callPhase, callSpaceOf } from "@appstrate/ui/transcript/call-outcome";
import { CreatedPackageLine, MemoryLine, SkillReadLine } from "@appstrate/ui/transcript/call-cards";
import { memoryWords, memoryWriteOf } from "@appstrate/ui/transcript/memory-write";
import { packageCreatedBy } from "@appstrate/ui/transcript/package-created";
import type { ToolCallItem } from "@appstrate/ui/transcript/rows";
import { skillLoadOf, skillLoadState } from "@appstrate/ui/transcript/skill-read";
import { useReachablePackageLink } from "../../hooks/use-sheet-opens";

interface CardProps {
  item: ToolCallItem;
  /** The run's own, where a call acts unless it says otherwise. */
  spaceId: string;
}

function CreatedPackage({ item, spaceId }: CardProps) {
  const packageLink = useReachablePackageLink();
  const created = packageCreatedBy(item);
  const href =
    created && packageLink(created.type, created.packageId, callSpaceOf(item) ?? spaceId);
  return href ? <CreatedPackageLine packageId={created.packageId} href={href} /> : null;
}

const SKILL_WORDS = {
  running: "chat:skills.load.live.running",
  read: "run.thread.skillRead",
  error: "chat:skills.load.live.error",
} as const;

function SkillRead({ item }: CardProps) {
  const { t } = useTranslation(["agents", "chat"]);
  const skill = skillLoadOf(asRecordOrNull(item.arguments) ?? undefined);
  if (!skill) return null;
  const phase = callPhase(item);
  const said = t(SKILL_WORDS[skillLoadState(phase)], { name: skill.name });
  return <SkillReadLine name={skill.name} phase={phase} said={said} />;
}

function WrittenMemory({ item }: CardProps) {
  const memory = memoryWriteOf(item);
  // An agent keeps structured values too (its checkpoint): the key names them.
  return memory && <MemoryLine memory={{ ...memory, text: memoryWords(memory.text) }} />;
}

const CARDS: Partial<Record<string, ComponentType<CardProps>>> = {
  invoke_operation: CreatedPackage,
  import_package_file: CreatedPackage,
  read_resource: SkillRead,
  read: SkillRead,
  note: WrittenMemory,
  edit_note: WrittenMemory,
  pin: WrittenMemory,
};

export function CallCard(props: CardProps) {
  const Card = CARDS[platformOwnName(props.item.name)];
  return Card ? <Card {...props} /> : null;
}
