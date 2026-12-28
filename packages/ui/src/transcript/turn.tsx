// SPDX-License-Identifier: Apache-2.0

/**
 * The two sides of an exchange, in the thread's column: what the person sent, at its end, and what
 * the agent did and answered, across it. A host with message elements of its own (the chat's
 * assistant-ui ones) puts a side under them with `asChild`: each passes on the props it is given.
 */

import * as React from "react";
import { TextCursorInputIcon } from "lucide-react";
import { cn } from "../cn.ts";
import { ActivityChevron, ActivityLabel, ActivityLine, ActivityTrigger } from "./activity-line.tsx";
import { FoldedLine } from "./folded-line.tsx";

/** The column a thread is read in. */
export const THREAD_WIDTH_CLASS = "w-full max-w-2xl";

/** The person's side: their files ({@link UserTurnFiles}), then their words ({@link UserBubble}) or a run's input ({@link InputLine}). */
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

/** What a run was given in place of words, on one line; its values open elsewhere, with `onOpen`. */
export function InputLine({ label, onOpen }: { label: string; onOpen?: (() => void) | undefined }) {
  return (
    <ActivityLine lead={<TextCursorInputIcon aria-hidden />}>
      {onOpen ? (
        <ActivityTrigger onClick={onOpen}>
          <ActivityLabel>{label}</ActivityLabel>
          <ActivityChevron />
        </ActivityTrigger>
      ) : (
        <ActivityLabel>{label}</ActivityLabel>
      )}
    </ActivityLine>
  );
}

/** {@link InputLine} where its values unfold under it. */
export function InputFold(props: Omit<React.ComponentProps<typeof FoldedLine>, "lead">) {
  return <FoldedLine {...props} lead={<TextCursorInputIcon aria-hidden />} />;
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
