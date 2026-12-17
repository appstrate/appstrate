// SPDX-License-Identifier: Apache-2.0

/** The shared subject glyphs (`@appstrate/ui/transcript/subject-glyph`), an agent drawn by its tile. */

import type { PresentationSubject } from "@appstrate/core/mcp-presentation";
import {
  SubjectGlyph as SharedSubjectGlyph,
  SubjectStack as SharedSubjectStack,
  type AgentGlyph,
} from "@appstrate/ui/transcript/subject-glyph";
import { subjectName } from "@appstrate/ui/transcript/tool-presentation";
import { KnownAgentGlyph } from "./agent-glyph.tsx";

const knownAgentGlyph: AgentGlyph = (subject, className) => (
  <KnownAgentGlyph
    agentRef={{ packageId: subject.id }}
    label={subjectName(subject)}
    className={className}
  />
);

export function SubjectGlyph(props: { subject: PresentationSubject; className?: string }) {
  return <SharedSubjectGlyph {...props} agentGlyph={knownAgentGlyph} />;
}

export function SubjectStack({ subjects }: { subjects: readonly PresentationSubject[] }) {
  return <SharedSubjectStack subjects={subjects} agentGlyph={knownAgentGlyph} />;
}
