// SPDX-License-Identifier: Apache-2.0

// A skill or agent named in a message as an inline chip: composer, sent bubble.

import { defaultDirectiveFormatter } from "@assistant-ui/core";
import type { DirectiveChipProps } from "@assistant-ui/react-lexical";
import { ReferenceChip } from "@appstrate/ui/components/reference-chip";
import {
  AGENT_DIRECTIVE,
  SKILL_DIRECTIVE,
  directiveSegments,
} from "@appstrate/shared-types/chat/directives";
import { KnownAgentGlyph } from "./agent-glyph.tsx";

interface ChipProps {
  directiveType: string;
  directiveId: string;
  label: string;
}

function DirectiveChip({ directiveType, directiveId, label }: ChipProps) {
  return (
    <ReferenceChip
      type={directiveType}
      label={label}
      icon={
        directiveType === AGENT_DIRECTIVE ? (
          <KnownAgentGlyph
            agentRef={{ promptName: directiveId }}
            label={label}
            className="size-full"
          />
        ) : undefined
      }
    />
  );
}

/**
 * The composer's chip, deleted with Backspace like a character. The editor turns any `:word[…]`
 * into a directive node — a restored or pasted draft too — so a type that is neither a skill nor an
 * agent is drawn as the text it was, never as a skill's chip (the send and a sent bubble read it as
 * text as well).
 */
export function ComposerDirectiveChip({ directiveType, directiveId, label }: DirectiveChipProps) {
  if (directiveType !== SKILL_DIRECTIVE && directiveType !== AGENT_DIRECTIVE) {
    return (
      <span data-directive-type={directiveType}>
        {defaultDirectiveFormatter.serialize({ type: directiveType, label, id: directiveId })}
      </span>
    );
  }
  return <DirectiveChip directiveType={directiveType} directiveId={directiveId} label={label} />;
}

/** A user message's text, its directives as chips. */
export function DirectiveText({ text }: { text: string }) {
  return (
    <>
      {directiveSegments(text).map((segment, index) =>
        segment.kind === "text" ? (
          <span key={index}>{segment.text}</span>
        ) : (
          <DirectiveChip
            key={index}
            directiveType={segment.type}
            directiveId={segment.id}
            label={segment.label}
          />
        ),
      )}
    </>
  );
}
