// SPDX-License-Identifier: Apache-2.0

// A skill or agent named in a message as an inline chip: composer, sent bubble.

import { defaultDirectiveFormatter } from "@assistant-ui/core";
import type { DirectiveChipProps } from "@assistant-ui/react-lexical";
import { ReferenceChip } from "@appstrate/ui/components/reference-chip";
import { AgentIcon } from "@appstrate/ui/transcript/agent-icon";
import { ReferencedText } from "@appstrate/ui/transcript/referenced-text";
import {
  AGENT_DIRECTIVE,
  SKILL_DIRECTIVE,
  directiveSegments,
} from "@appstrate/shared-types/chat/directives";
import { useKnownAgent } from "./use-chat-commands.ts";

function KnownAgentIcon({ id, label }: { id: string; label: string }) {
  const agent = useKnownAgent({ promptName: id });
  return <AgentIcon agent={agent} label={label} className="size-full" />;
}

/**
 * The composer's chip, deleted with Backspace like a character. The editor turns any `:word[…]`
 * into a directive node — a restored or pasted draft too — so a type that is neither a skill nor an
 * agent is drawn as the text it was, never as a skill's chip (the send and a sent bubble read it as
 * text as well).
 */
export function ComposerDirectiveChip({ directiveType, directiveId, label }: DirectiveChipProps) {
  if (directiveType !== SKILL_DIRECTIVE && directiveType !== AGENT_DIRECTIVE) {
    return defaultDirectiveFormatter.serialize({ type: directiveType, label, id: directiveId });
  }
  const icon =
    directiveType === AGENT_DIRECTIVE ? (
      <KnownAgentIcon id={directiveId} label={label} />
    ) : undefined;
  return <ReferenceChip label={label} icon={icon} />;
}

/** A user message's text, its directives as chips. */
export function DirectiveText({ text }: { text: string }) {
  return (
    <ReferencedText
      segments={directiveSegments(text)}
      renderAgentIcon={({ id, label }) => <KnownAgentIcon id={id} label={label} />}
    />
  );
}
