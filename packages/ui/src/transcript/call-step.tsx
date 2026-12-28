// SPDX-License-Identifier: Apache-2.0

/**
 * A tool call on one step line, wherever it is drawn (`CallLine`): the thread names it on a line
 * that opens it in the side panel (`ToolCallLine` given `onOpen`), as a run's Trace does; a run drawn
 * inside another and an agent's page of the chat's panel hold its detail under the same line
 * (`CallStep`). Presentational: everything comes by props, so it reads no chat host and no
 * assistant-ui state. The line holds the lead, the line's control
 * (label, id), what follows it, and the failure's cross. What the failure says is detail: the
 * context panel holds it, never the line.
 */

import * as React from "react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../components/collapsible.tsx";
import {
  ACTIVITY_CONTENT_CLASS,
  ACTIVITY_DETAIL_CLASS,
  ActivityChevron,
  ActivityId,
  ActivityLabel,
  ActivityLine,
  ActivityTrigger,
  FailedGlyph,
} from "./activity-line.tsx";

/** What a call's line says besides its control. */
interface CallLineFacts {
  lead: React.ReactNode;
  /** What follows the control (a count, a space, a duration), each `shrink-0`; absent when none. */
  trailing?: React.ReactNode;
  /** The call failed: a cross, an image named by `label`, ends the line. */
  failure?: { label: string } | undefined;
}

/** A call's name in its line's control: its label, shimmering while it runs, then its target. */
export function CallName({
  label,
  idText,
  running = false,
}: {
  label: React.ReactNode;
  idText?: string | undefined;
  running?: boolean;
}) {
  return (
    <>
      <ActivityLabel active={running}>{label}</ActivityLabel>
      {idText ? <ActivityId>{idText}</ActivityId> : null}
    </>
  );
}

/**
 * The line, around its control. What lands with the result (duration, cross) follows the control
 * on a line of fixed height: its arrival moves nothing.
 */
export function CallLine({
  control,
  lead,
  trailing,
  failure,
  current = false,
}: CallLineFacts & {
  control: React.ReactNode;
  /** What it opens is on screen: the line is tinted, past its edges, and moves nothing. */
  current?: boolean;
}) {
  return (
    <ActivityLine
      lead={lead}
      className={current ? "bg-primary/15 text-primary -mx-1.5 w-fit rounded-md px-1.5" : undefined}
    >
      {control}
      {trailing}
      {failure ? <FailedGlyph label={failure.label} /> : null}
    </ActivityLine>
  );
}

type CallStepProps = Omit<React.HTMLAttributes<HTMLDivElement>, "children"> &
  CallLineFacts &
  React.ComponentProps<typeof CallName> & {
    ref?: React.Ref<HTMLDivElement>;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    /** The call's detail, drawn in a card under the line once it opens. */
    children: React.ReactNode;
  };

/** The panel's call: its line a disclosure, its detail in a card under it. */
export function CallStep({
  lead,
  label,
  idText,
  running,
  trailing,
  failure,
  open,
  onOpenChange,
  children,
  ...root
}: CallStepProps) {
  return (
    <Collapsible {...root} open={open} onOpenChange={onOpenChange}>
      <CallLine
        lead={lead}
        trailing={trailing}
        failure={failure}
        control={
          // What follows it stands at the line's end, one under the other.
          <CollapsibleTrigger render={<ActivityTrigger className="mr-auto" />}>
            <CallName label={label} idText={idText} running={running} />
            <ActivityChevron />
          </CollapsibleTrigger>
        }
      />
      <CollapsibleContent className={ACTIVITY_CONTENT_CLASS}>
        <div className={ACTIVITY_DETAIL_CLASS}>
          <div className="bg-card rounded-lg border p-3">{children}</div>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
