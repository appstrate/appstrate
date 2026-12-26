// SPDX-License-Identifier: Apache-2.0

import { useId, type ComponentProps, type ReactNode } from "react";
import { MessageCircleQuestionIcon } from "lucide-react";
import { cn } from "../cn.ts";

/** The card of a question to the person, in the chat and on the page of the run that asked. */
export function QuestionFrame({
  title,
  heading: Heading,
  actions,
  className,
  children,
  ...section
}: Omit<ComponentProps<"section">, "title"> & {
  title: string;
  heading: "h2" | "h3";
  /** On the title's line: they come and go, and move nothing. */
  actions?: ReactNode;
}) {
  const titleId = useId();
  return (
    <section
      aria-labelledby={titleId}
      {...section}
      className={cn(
        "border-border bg-card flex min-w-0 flex-col gap-4 rounded-lg border p-4 text-sm",
        className,
      )}
    >
      <div className="flex flex-wrap items-start justify-end gap-x-2">
        <Heading
          id={titleId}
          className="flex min-w-0 flex-1 basis-48 items-start gap-2 font-medium"
        >
          <MessageCircleQuestionIcon
            aria-hidden
            className="text-muted-foreground mt-0.5 size-4 shrink-0"
          />
          {title}
        </Heading>
        {actions}
      </div>
      {children}
    </section>
  );
}
