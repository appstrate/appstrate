// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

/** One fact about the package: icon and label on the left, value on the right. */
export function PropertyRow({
  icon: Icon,
  label,
  hint,
  children,
}: {
  icon: LucideIcon;
  label: string;
  /** The rule behind the value, when it is not obvious from the value itself. */
  hint?: string;
  children: ReactNode;
}) {
  return (
    // One line, always (same height): a long value is truncated with its text in `title`.
    <div className="flex h-10 items-center gap-4">
      <dt className="text-muted-foreground flex w-40 shrink-0 items-center gap-2 text-sm">
        <Icon className="size-3.5 shrink-0" aria-hidden />
        {label}
      </dt>
      <dd className="flex min-w-0 flex-1 items-baseline gap-3 text-sm">
        <span
          className="min-w-0 truncate"
          title={typeof children === "string" ? children : undefined}
        >
          {children}
        </span>
        {hint && (
          <span className="text-muted-foreground ml-auto hidden shrink-0 text-xs sm:inline">
            {hint}
          </span>
        )}
      </dd>
    </div>
  );
}
