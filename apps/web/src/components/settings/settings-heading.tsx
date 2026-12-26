// SPDX-License-Identifier: Apache-2.0
import type { ReactNode } from "react";
import { cn } from "@appstrate/ui/cn";

/** Shared hierarchy for organization, workspace, package and bundle settings. */
export function SettingsHeading({
  title,
  description,
  level = "page",
  as: Heading = level === "page" ? "h2" : "h3",
  aside,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  level?: "page" | "group";
  /** The title's rank, where nothing but the page's own title stands above a group. */
  as?: "h2" | "h3";
  /** What follows the title on its line: how the write went, a deed. */
  aside?: ReactNode;
  className?: string;
}) {
  const heading = (
    <Heading className={cn("font-semibold", level === "page" ? "text-xl" : "text-base")}>
      {title}
    </Heading>
  );
  return (
    <header className={cn(level === "page" ? "mb-6" : "mb-4", className)}>
      {aside ? (
        <div className="flex min-h-8 items-center gap-3">
          {heading}
          {aside}
        </div>
      ) : (
        heading
      )}
      {description && (
        <div className="text-muted-foreground mt-1 max-w-2xl text-sm leading-relaxed">
          {description}
        </div>
      )}
    </header>
  );
}
