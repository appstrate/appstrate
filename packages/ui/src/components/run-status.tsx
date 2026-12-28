// SPDX-License-Identifier: Apache-2.0

import { Ban, CheckCircle2, CircleDashed, Clock, XCircle } from "lucide-react";
import { cn } from "../cn.ts";
import { Spinner } from "./spinner.tsx";

const TONE = {
  success: "text-success",
  failed: "text-destructive",
  running: "text-primary",
  pending: "text-muted-foreground",
  timeout: "text-warning",
  cancelled: "text-muted-foreground",
};

const STILL_ICON = {
  pending: CircleDashed,
  success: CheckCircle2,
  failed: XCircle,
  timeout: Clock,
  cancelled: Ban,
};

/**
 * The glyph of a run status, in the theme's semantic tone: a spinner while the
 * run is going, a distinct still icon before it starts and per way it ended, so
 * that no two differ by their tone alone. Nothing for an unknown status.
 */
export function RunStatusIcon({ status, className }: { status: string; className?: string }) {
  const tone = TONE[status as keyof typeof TONE];
  if (!tone) return null;
  if (status === "running") {
    return <Spinner className={cn(tone, className)} />;
  }
  const Icon = STILL_ICON[status as keyof typeof STILL_ICON];
  return <Icon className={cn(tone, className)} />;
}
