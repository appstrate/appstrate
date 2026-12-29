// SPDX-License-Identifier: Apache-2.0

import * as React from "react";
import { BookOpenIcon, BotIcon, CircleUserIcon } from "lucide-react";
import type { PresentationSubject } from "@appstrate/core/mcp-presentation";
import { cn } from "../cn.ts";
import { IntegrationIcon } from "../components/integration-icon.tsx";
import { TileStack } from "../components/tile-stack.tsx";
import { subjectIconSrc, subjectName } from "./tool-presentation.ts";

/** How a host, which knows its agents' icons, draws one's tile; default: a bot glyph. */
export type AgentGlyph = React.ComponentType<{
  packageId: string;
  label: string;
  className?: string;
}>;

/** The glyph of what a call acted on: the integration's logo, the agent's tile, the user. */
export function SubjectGlyph({
  subject,
  className = "size-4",
  agentGlyph: Agent,
}: {
  subject: PresentationSubject;
  className?: string;
  agentGlyph?: AgentGlyph | undefined;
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
      return Agent ? (
        <Agent packageId={subject.id} label={subjectName(subject)} className={className} />
      ) : (
        <BotIcon className={`text-muted-foreground ${className} shrink-0`} />
      );
    case "skill":
      return <BookOpenIcon className={`text-muted-foreground ${className} shrink-0`} />;
    case "user":
      return <CircleUserIcon className={`text-muted-foreground ${className} shrink-0`} />;
  }
}

/** Glyphs drawn before the rest is counted: as many as every stack of the app shows. */
const MAX_STACKED = 3;

/** One glyph of a {@link GlyphStack}: a key unique in the stack, and the glyph (size-3.5). */
interface StackedGlyph {
  readonly key: string;
  readonly node: React.ReactNode;
}

/** The size and corners of a glyph's tile, which the « +N » tile takes too. */
const GLYPH_TILE = "size-3.5 rounded-sm";

/**
 * The line's overlapping glyphs, past three « +N »: the one stack a group's subjects and a run's
 * agent share, drawn by the app's one stack ({@link TileStack}), ringed in the card's colour.
 */
function GlyphStack({ items }: { items: readonly StackedGlyph[] }) {
  if (items.length === 0) return null;
  return (
    <span className="flex shrink-0 [--tile-ring:var(--card)]" aria-hidden="true">
      <TileStack
        items={items}
        keyOf={(item) => item.key}
        render={(item, className) => (
          <span className={cn("inline-flex shrink-0", GLYPH_TILE, className)}>{item.node}</span>
        )}
        tileClass={GLYPH_TILE}
        max={MAX_STACKED}
      />
    </span>
  );
}

/** Glyphs of distinct subjects (a search's results, a group's reads). */
export function SubjectStack({
  subjects,
  agentGlyph,
}: {
  subjects: readonly PresentationSubject[];
  agentGlyph?: AgentGlyph | undefined;
}) {
  const items = React.useMemo(() => {
    const seen = new Set<string>();
    return subjects.flatMap((s): StackedGlyph[] => {
      const key = `${s.kind}:${s.id}`;
      if (seen.has(key)) return [];
      seen.add(key);
      return [
        {
          key,
          node: <SubjectGlyph subject={s} className="size-3.5" agentGlyph={agentGlyph} />,
        },
      ];
    });
  }, [subjects, agentGlyph]);
  return <GlyphStack items={items} />;
}
