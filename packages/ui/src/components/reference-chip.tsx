// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { BookOpenIcon } from "lucide-react";
import { cn } from "../cn.ts";

/** A 1em square on the text's baseline: its content is out of flow, so it cannot move it. */
function ChipSlot({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <span className={cn("relative inline-block size-[1em] shrink-0 align-[-0.125em]", className)}>
      <span className="absolute inset-0 flex items-center justify-center">{children}</span>
    </span>
  );
}

/** A skill or an agent named inside a text or a thread, led by the skill's book or by its `icon`. */
export function ReferenceChip({
  type,
  icon,
  label,
  className,
}: {
  type: string;
  icon?: ReactNode;
  label: string;
  className?: string;
}) {
  return (
    <span
      data-testid="directive-chip"
      data-directive-type={type}
      // Inline, not flex: it keeps the line's baseline and height, its border on each wrapped piece.
      className={cn(
        "bg-muted text-foreground mx-0.5 rounded-md border box-decoration-clone px-1.5",
        className,
      )}
    >
      <ChipSlot className="mr-1">
        {icon ?? <BookOpenIcon className="text-muted-foreground size-full" aria-hidden="true" />}
      </ChipSlot>
      <span>{label}</span>
    </span>
  );
}
