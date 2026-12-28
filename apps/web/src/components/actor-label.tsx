// SPDX-License-Identifier: Apache-2.0

import { User, Building2 } from "lucide-react";
import { cn } from "@appstrate/ui/cn";

interface ActorLabelProps {
  actor_type: "user" | "end_user" | null;
  actor_name: string | null;
  iconSize?: string;
  className?: string;
}

/**
 * Renders the actor (member or end-user) a schedule, or an integration's call, runs as.
 * On one line: a cell raises it above the row's link (`relative z-10`) for the full name on hover.
 */
export function ActorLabel({
  actor_type,
  actor_name,
  iconSize = "size-3",
  className,
}: ActorLabelProps) {
  if (!actor_name) return null;

  const Icon = actor_type === "end_user" ? Building2 : User;

  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1", className)} title={actor_name}>
      <Icon className={cn("shrink-0", iconSize)} />
      <span className="truncate">{actor_name}</span>
    </span>
  );
}
