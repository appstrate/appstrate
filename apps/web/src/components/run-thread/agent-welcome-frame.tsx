// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { cn } from "@appstrate/ui/cn";
import { THREAD_COLUMN_CLASS } from "@appstrate/ui/transcript/turn";

/**
 * A conversation with an agent before its first message, laid out as the assistant's: who the agent
 * is over the box, in the middle of the page, the box alone at the bottom on a phone.
 */
export function AgentWelcomeFrame({
  icon,
  name,
  description,
  box,
}: {
  icon: ReactNode;
  name: ReactNode;
  description: ReactNode;
  box: ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto md:justify-center-safe">
      <div
        className={cn(
          "flex flex-1 flex-col items-stretch gap-6 max-md:pb-4 md:flex-none",
          THREAD_COLUMN_CLASS,
        )}
      >
        <div className="flex flex-1 flex-col items-center justify-center text-center md:flex-none">
          {icon}
          <h1 className="mt-3 max-w-full text-2xl font-semibold tracking-tight break-words">
            {name}
          </h1>
          {description && (
            <p className="text-muted-foreground mt-1 max-w-full text-base break-words md:text-sm">
              {description}
            </p>
          )}
        </div>
        {box}
      </div>
    </div>
  );
}
