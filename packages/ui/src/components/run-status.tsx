// SPDX-License-Identifier: Apache-2.0

import {
  Ban,
  CheckCircle2,
  CircleDashed,
  Clock,
  MessageCircleQuestionIcon,
  MessageCircleReplyIcon,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import type { RunStatus } from "@appstrate/core/run-status";
import { cn } from "../cn.ts";
import { Spinner } from "./spinner.tsx";

interface StatusGlyph {
  tone: string;
  Icon: LucideIcon | typeof Spinner;
}

/** `answered`: a run whose question waits for nobody any more, though its status stays. */
const GLYPH: Record<RunStatus | "answered", StatusGlyph> = {
  pending: { tone: "text-muted-foreground", Icon: CircleDashed },
  running: { tone: "text-primary", Icon: Spinner },
  success: { tone: "text-success", Icon: CheckCircle2 },
  input_required: { tone: "text-warning", Icon: MessageCircleQuestionIcon },
  answered: { tone: "text-muted-foreground", Icon: MessageCircleReplyIcon },
  failed: { tone: "text-destructive", Icon: XCircle },
  timeout: { tone: "text-warning", Icon: Clock },
  cancelled: { tone: "text-muted-foreground", Icon: Ban },
};

/**
 * The glyph of a run status, in the theme's semantic tone: a spinner while the
 * run is going, a distinct still icon before it starts and per way it ended, so
 * that no two differ by their tone alone. Nothing for an unknown status.
 */
export function RunStatusIcon({ status, className }: { status: string; className?: string }) {
  const glyph = (GLYPH as Partial<Record<string, StatusGlyph>>)[status];
  return glyph ? <glyph.Icon className={cn(glyph.tone, className)} /> : null;
}
