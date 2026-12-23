// SPDX-License-Identifier: Apache-2.0

import type { CSSProperties, ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@appstrate/ui/cn";

/**
 * The indentation of a row `level` runs below the first one. Capped: a tree has no depth limit, and
 * the levels would otherwise take the room of the name they lead to.
 */
export function LevelIndent({ level }: { level: number }) {
  if (level === 0) return null;
  return (
    <span
      aria-hidden
      style={{ "--level": level } as CSSProperties}
      className="w-[calc(min(var(--level),3)*0.75rem)] @lg/table:w-[calc(min(var(--level),5)*1.25rem)]"
    />
  );
}

/**
 * The room before a row's identity: its level's indentation, then the button that unfolds it, or
 * what the list draws there for a row with nothing to unfold (`leaf`).
 */
export function UnfoldLead({
  level,
  unfold,
  leaf,
}: {
  level: number;
  unfold?: { label: string; open: boolean; onToggle: () => void };
  leaf?: ReactNode;
}) {
  return (
    <>
      <LevelIndent level={level} />
      {unfold ? (
        <button
          type="button"
          aria-expanded={unfold.open}
          aria-label={unfold.label}
          onClick={unfold.onToggle}
          // On touch, a thumb's 44 px around the drawn 24.
          className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-ring desktop-pointer:after:hidden relative flex size-6 cursor-pointer items-center justify-center rounded-md after:absolute after:-inset-2.5 focus-visible:outline-2"
        >
          <ChevronRight
            size={16}
            aria-hidden
            className={cn("transition-transform", unfold.open && "rotate-90")}
          />
        </button>
      ) : (
        <span aria-hidden className="flex size-6 items-center justify-center">
          {leaf}
        </span>
      )}
    </>
  );
}
