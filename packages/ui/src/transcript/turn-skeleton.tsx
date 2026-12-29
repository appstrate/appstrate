// SPDX-License-Identifier: Apache-2.0

/**
 * The turns of `turn.tsx` on their way: a one-line bubble is 42px below `md` and 38px from it, a
 * prose line 28px then 24px, an activity line the live one's height.
 */

import type { ComponentProps, ReactNode } from "react";
import { cn } from "../cn.ts";
import { Skeleton } from "../components/skeleton.tsx";
import { ACTIVITY_LINE_HEIGHT_CLASS } from "./activity-line.tsx";
import { TurnFooter, UserTurnFooter } from "./turn-footer.tsx";
import { AgentTurn, UserTurn } from "./turn.tsx";

/** A one-line bubble; `width`: its width class. */
export function UserTurnSkeleton({ width }: { width: string }) {
  return <Skeleton aria-hidden className={cn("ml-auto h-[42px] rounded-2xl md:h-[38px]", width)} />;
}

/** A settled activity's line, its label on the column's edge, over the answer's; width classes. */
export function AgentTurnSkeleton({
  activity,
  lines,
}: {
  activity: string;
  lines: readonly string[];
}) {
  return (
    <div aria-hidden className="flex flex-col gap-1">
      <div className={cn("flex items-center", ACTIVITY_LINE_HEIGHT_CLASS)}>
        <Skeleton className={cn("h-3.5", activity)} />
      </div>
      <div className="flex flex-col gap-3 md:gap-2.5">
        {lines.map((width, index) => (
          <Skeleton key={index} className={cn("h-4 md:h-3.5", width)} />
        ))}
      </div>
    </div>
  );
}

/** Both sides of an exchange, each over its row; `children`: what the agent's holds already. */
export function ExchangeSkeleton({
  said,
  children,
  ...answer
}: { said: string; children?: ReactNode } & ComponentProps<typeof AgentTurnSkeleton>) {
  return (
    <>
      <UserTurn>
        <UserTurnSkeleton width={said} />
        <UserTurnFooter />
      </UserTurn>
      <AgentTurn>
        <AgentTurnSkeleton {...answer} />
        <TurnFooter>{children}</TurnFooter>
      </AgentTurn>
    </>
  );
}
