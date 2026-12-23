// SPDX-License-Identifier: Apache-2.0

import { cn } from "@appstrate/ui/cn";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { SkeletonLine } from "../../components/skeleton-line";

/** A call's line on its way: its icon's square and its label's bar. */
export function CallLineSkeleton({ width }: { width: string }) {
  return (
    <div className="desktop-pointer:h-8 flex h-10 items-center gap-2">
      <Skeleton className="size-4 shrink-0 rounded-sm" />
      <SkeletonLine className={cn("text-sm", width)} />
    </div>
  );
}
