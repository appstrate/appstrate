// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { cn } from "../cn.ts";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../components/collapsible.tsx";
import {
  ACTIVITY_CONTENT_CLASS,
  ACTIVITY_DETAIL_CLASS,
  ActivityChevron,
  ActivityLabel,
  ActivityLine,
  ActivityTrigger,
} from "./activity-line.tsx";

/** An activity's line that unfolds what it holds under its label. */
export function FoldedLine({
  lead,
  label,
  active,
  open,
  onOpenChange,
  className,
  children,
}: {
  lead: ReactNode;
  label: string;
  /** What it names is in progress. */
  active?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Of what it holds. */
  className?: string;
  children: ReactNode;
}) {
  return (
    <Collapsible open={open} onOpenChange={onOpenChange}>
      <ActivityLine lead={lead}>
        <CollapsibleTrigger render={<ActivityTrigger />}>
          <ActivityLabel active={active}>{label}</ActivityLabel>
          <ActivityChevron />
        </CollapsibleTrigger>
      </ActivityLine>
      <CollapsibleContent className={ACTIVITY_CONTENT_CLASS}>
        <div className={cn(ACTIVITY_DETAIL_CLASS, className)}>{children}</div>
      </CollapsibleContent>
    </Collapsible>
  );
}
