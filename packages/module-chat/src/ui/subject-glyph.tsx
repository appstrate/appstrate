// SPDX-License-Identifier: Apache-2.0

import * as React from "react";
import { BookOpenIcon, CircleUserIcon } from "lucide-react";
import type { PresentationSubject } from "@appstrate/core/mcp-presentation";
import { IntegrationIcon } from "@appstrate/ui/components/integration-icon";
import { KnownAgentGlyph } from "./agent-glyph.tsx";
import { subjectIconSrc, subjectName } from "./tool-presentation.ts";

/** The glyph of what a call acted on: the integration's logo, the agent's tile, the user. */
export function SubjectGlyph({
  subject,
  className = "size-4",
}: {
  subject: PresentationSubject;
  className?: string;
}) {
  switch (subject.kind) {
    case "integration":
      return (
        <IntegrationIcon
          src={subjectIconSrc(subject)}
          className={`${className} shrink-0 rounded-sm`}
        />
      );
    case "agent":
      return (
        <KnownAgentGlyph
          agentRef={{ packageId: subject.id }}
          label={subjectName(subject)}
          className={className}
        />
      );
    case "skill":
      return <BookOpenIcon className={`text-muted-foreground ${className} shrink-0`} />;
    case "user":
      return <CircleUserIcon className={`text-muted-foreground ${className} shrink-0`} />;
  }
}

const MAX_STACKED = 4;

/** One glyph of a {@link GlyphStack}: a key unique in the stack, and the glyph (size-3.5). */
export interface StackedGlyph {
  readonly key: string;
  readonly node: React.ReactNode;
}

/** The line's overlapping glyphs, past 4 « +N »: the one stack a group's subjects and a run's agent share. */
export function GlyphStack({ items }: { items: readonly StackedGlyph[] }) {
  if (items.length === 0) return null;
  const hidden = items.length - MAX_STACKED;
  return (
    <span className="flex shrink-0 items-center -space-x-1" aria-hidden="true">
      {items.slice(0, MAX_STACKED).map((item) => (
        <span key={item.key} className="ring-card inline-flex rounded-sm ring-2">
          {item.node}
        </span>
      ))}
      {hidden > 0 ? (
        <span className="bg-muted text-muted-foreground ring-card inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-sm px-0.5 text-[9px] leading-none font-medium tabular-nums ring-2">
          +{hidden}
        </span>
      ) : null}
    </span>
  );
}

/** Glyphs of distinct subjects (a search's results, a group's reads). */
export function SubjectStack({ subjects }: { subjects: readonly PresentationSubject[] }) {
  const items = React.useMemo(() => {
    const seen = new Set<string>();
    return subjects.flatMap((s): StackedGlyph[] => {
      const key = `${s.kind}:${s.id}`;
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ key, node: <SubjectGlyph subject={s} className="size-3.5" /> }];
    });
  }, [subjects]);
  return <GlyphStack items={items} />;
}
