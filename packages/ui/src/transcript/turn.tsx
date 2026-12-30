// SPDX-License-Identifier: Apache-2.0

/**
 * The two sides of an exchange, in the thread's column: what the person sent, at its end, and what
 * the agent did and answered, across it. A host with message elements of its own (the chat's
 * assistant-ui ones) puts a side under them with `asChild`: each passes on the props it is given.
 */

import * as React from "react";
import { cn } from "../cn.ts";

/** The column a thread is read in. */
export const THREAD_WIDTH_CLASS = "w-full max-w-2xl";

/** The column that holds it with its side margins, which add to that width. */
export const THREAD_COLUMN_CLASS = "mx-auto w-full max-w-[44rem] px-4";

/** The box a message is written in. The gap between its rows is each caller's. */
export const COMPOSER_FRAME_CLASS =
  "bg-card flex w-full flex-col rounded-xl border px-3 py-2 shadow-sm";

/** The person's side: their files ({@link UserTurnFiles}), then their words ({@link UserBubble}). */
export function UserTurn({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      {...props}
      className={cn(THREAD_WIDTH_CLASS, "group flex flex-col items-end py-2", className)}
    />
  );
}

export function UserTurnFiles({ children }: { children: React.ReactNode }) {
  return <div className="mb-1 flex max-w-[80%] flex-wrap justify-end gap-1.5">{children}</div>;
}

/** The composer's text size, so a message keeps its size when sent. */
export function UserBubble({ children }: { children: React.ReactNode }) {
  return (
    <div className="bg-card text-foreground desktop-pointer:text-sm max-w-[80%] rounded-2xl border px-4 py-2 text-base break-words whitespace-pre-wrap shadow-sm">
      {children}
    </div>
  );
}

/** The agent's side: what it did and answered ({@link AgentTurnBody}), then its row (`turn-footer.tsx`). */
export function AgentTurn({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div {...props} className={cn(THREAD_WIDTH_CLASS, "group flex flex-col py-2", className)} />
  );
}

/**
 * Sized like the person's bubble: by pointer (the markdown sizes its own prose:
 * `TRANSCRIPT_PROSE_CLASS`, `transcript-markdown.ts`).
 */
export function AgentTurnBody({ children }: { children: React.ReactNode }) {
  return (
    <div className="text-foreground desktop-pointer:text-sm text-base leading-relaxed">
      {children}
    </div>
  );
}
