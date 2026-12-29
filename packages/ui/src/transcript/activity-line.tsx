// SPDX-License-Identifier: Apache-2.0

/**
 * The one line the thread draws for what the assistant does besides writing: an activity group's
 * header, and each step under it (a reasoning, a tool call). No box: a 16px lead slot on the text
 * column's edge when the line has something to lead with (a step's icon), a label, what follows it,
 * a chevron when it opens something. A group of the thread's own has no lead: its label starts on
 * the column's edge, like the text around it. Every line has the same height.
 */

import * as React from "react";
import { ChevronRightIcon, XIcon } from "lucide-react";
import { cn } from "../cn.ts";

/**
 * The room around a line that stands in the message's flow (a group, a run).
 * `isolate`: what the host draws on a step (a space's tile) layers inside the block, not over
 * the sticky composer the block scrolls behind.
 */
export const ACTIVITY_BLOCK_CLASS = "isolate my-1";

/** A thumb's height on touch, a compact row under a mouse. */
export const ACTIVITY_LINE_HEIGHT_CLASS = "desktop-pointer:h-8 h-10";

const LINE_CLASS = `text-muted-foreground ${ACTIVITY_LINE_HEIGHT_CLASS} flex min-w-0 items-center gap-2 text-sm`;

/**
 * A fixed slot: a glyph or an icon swap in it without moving the label. A bare icon is sized to the
 * slot; a tile sizes what it draws itself (an identity tile's glyph is a share of it).
 */
export function ActivityLead({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <span
      className={cn("flex size-4 shrink-0 items-center justify-center [&>svg]:size-4", className)}
    >
      {children}
    </span>
  );
}

/**
 * A line arriving under a rail already on screen grows from no height and fades in; the
 * `desktop-pointer` start overrides the line's own `desktop-pointer` height.
 */
const LINE_ENTRY_CLASS =
  "duration-slow ease-surface motion-safe:transition-[height,opacity] motion-safe:starting:h-0 motion-safe:starting:desktop-pointer:h-0 motion-safe:starting:opacity-0";

/** `true` once the enclosing rail has committed: the rail is on screen. `null` outside any rail. */
const RailOnScreenContext = React.createContext<boolean | null>(null);

/**
 * A line under a rail eases in when it mounts while the rail is already on screen (a step or a log
 * line arriving live); one that mounts with the rail (first render, an unfolded disclosure, a
 * reopened history) does not move. Outside a rail (a header) it never animates. The entry is decided
 * once, at the line's first render.
 */
export function ActivityLine({
  lead,
  className,
  children,
  ...rest
}: React.HTMLAttributes<HTMLDivElement> & {
  /** `null`: no slot, the label on the column's edge. */
  lead: React.ReactNode;
}) {
  const railOnScreen = React.useContext(RailOnScreenContext);
  const [enters] = React.useState(() => railOnScreen === true);
  return (
    <div {...rest} className={cn(LINE_CLASS, enters && LINE_ENTRY_CLASS, className)}>
      {lead == null ? null : <ActivityLead>{lead}</ActivityLead>}
      {children}
    </div>
  );
}

/** The line's disclosure: text that darkens under the pointer, no surface of its own. */
export function ActivityTrigger({
  className,
  type = "button",
  ref,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { ref?: React.Ref<HTMLButtonElement> }) {
  return (
    <button
      ref={ref}
      type={type}
      className={cn(
        "group hover:text-foreground ring-offset-background focus-visible:ring-ring duration-fast ease-surface flex h-full min-w-0 items-center gap-1.5 rounded-sm text-left font-normal transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none",
        className,
      )}
      {...props}
    />
  );
}

/** Turns once its trigger's panel is open (`data-panel-open`). */
export function ActivityChevron() {
  return (
    <ChevronRightIcon
      aria-hidden
      className="duration-fast ease-surface size-3.5 shrink-0 transition-transform group-data-panel-open:rotate-90"
    />
  );
}

/** What a line says; where it opens elsewhere (`onOpen`), a button with the chevron at its end. */
export function ActivityOpening({
  onOpen,
  children,
}: {
  onOpen: (() => void) | undefined;
  children: React.ReactNode;
}) {
  if (!onOpen) return children;
  return (
    <ActivityTrigger className="mr-auto" onClick={onOpen}>
      {children}
      <ActivityChevron />
    </ActivityTrigger>
  );
}

/**
 * The small red cross of a failed call, the only red its row keeps. Given a `label` it is an image
 * named by it; without one it is decorative, beside a text that already says the failure.
 */
export function FailedGlyph({ label }: { label?: string }) {
  return (
    <span
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
      className="text-destructive shrink-0"
    >
      <XIcon className="size-3.5" />
    </span>
  );
}

/** A label, shimmering while what it names is in progress (`.shimmer-text`). */
export function ActivityLabel({
  active = false,
  className,
  children,
}: {
  active?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <span className={cn("min-w-0 truncate", active && "shimmer-text", className)}>{children}</span>
  );
}

/**
 * What a line names precisely (an operation, a path, an id), in monospace after its label. In a
 * narrow line it gives way first: its shrink factor leaves its label less than a layout unit to
 * lose, so the label keeps its last letters until the id has no room left. A path is cut at its
 * start: its end tells it from the others.
 */
export function ActivityId({ children }: { children: string }) {
  const path = /^\S*\/\S*$/.test(children);
  return (
    <code className={cn("min-w-0 shrink-[999999] truncate text-xs", path && "[direction:rtl]")}>
      {path ? <bdi dir="ltr">{children}</bdi> : children}
    </code>
  );
}

/**
 * The steps under a header: a rule under its lead slot, their own slots under its label. It tells
 * its lines when it is on screen (after its first commit), so only lines added afterwards ease in.
 */
export function ActivityRail({ children }: { children: React.ReactNode }) {
  const [onScreen, setOnScreen] = React.useState(false);
  // One render after the first commit, the documented two-pass pattern: there is no external
  // system to subscribe to, only "this rail has painted".
  // oxlint-disable-next-line react/set-state-in-effect -- one-shot mount flag
  React.useEffect(() => setOnScreen(true), []);
  return (
    <RailOnScreenContext value={onScreen}>
      <div className="border-border ml-2 border-l pl-[15px]">{children}</div>
    </RailOnScreenContext>
  );
}

/** What opens under a step, aligned on its label. */
export const ACTIVITY_DETAIL_CLASS = "pb-2 pl-6";

/** A line's disclosure: its height eases open and shut (Base UI's measured height). */
export const ACTIVITY_CONTENT_CLASS =
  "duration-base ease-surface h-(--collapsible-panel-height) overflow-hidden data-ending-style:h-0 data-starting-style:h-0 motion-safe:transition-[height]";
