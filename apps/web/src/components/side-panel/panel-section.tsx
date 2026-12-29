// SPDX-License-Identifier: Apache-2.0

import { useId, type ReactNode } from "react";
import { cn } from "@appstrate/ui/cn";
import { TargetArrow, TargetLink, type ActionTarget } from "../action-target";

/** A tab of the panel made of sections: one under the other, a rule between them, edge to edge. */
export const PANEL_SECTIONS_CLASS = "divide-y";

export const PANEL_SECTION_CLASS = "flex flex-col gap-3 px-4 py-4";

/**
 * A titled section of a panel's tab: no box, no ground of its own. What it holds is laid out by its
 * width (`@container/section`).
 */
export function PanelSection({
  title,
  quiet = false,
  aside,
  headerAction,
  flush = false,
  className,
  children,
}: {
  title: string;
  /** The title stands back from the facts under it. */
  quiet?: boolean;
  /** What the section comes to, at the end of the title's row. */
  aside?: ReactNode;
  /** Makes the title's row lead somewhere; `label` names that destination. */
  headerAction?: ({ label: string } & ActionTarget) | undefined;
  /** What is under the title runs edge to edge (a table). */
  flush?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const headingId = useId();
  const head = (
    <>
      <h3 id={headingId} className={cn("font-semibold", quiet && "text-muted-foreground")}>
        {title}
      </h3>
      {aside}
      {headerAction && <TargetArrow className="text-muted-foreground size-4 self-center" />}
    </>
  );
  const headClass = cn(
    "flex flex-wrap items-baseline justify-between gap-x-3 text-sm",
    flush && "px-4",
  );
  return (
    <section
      aria-labelledby={headingId}
      className={cn("@container/section", PANEL_SECTION_CLASS, flush && "px-0 pb-0", className)}
    >
      {headerAction ? (
        <TargetLink
          target={headerAction}
          label={headerAction.label}
          className={cn(
            headClass,
            "group focus-visible:ring-ring relative rounded-sm text-left outline-none after:absolute after:-inset-x-4 after:-inset-y-3 focus-visible:ring-2",
          )}
        >
          {head}
        </TargetLink>
      ) : (
        <div className={headClass}>{head}</div>
      )}
      {children}
    </section>
  );
}
