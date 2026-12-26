// SPDX-License-Identifier: Apache-2.0

import {
  Ban,
  CheckCircle2,
  CircleHelp,
  Clock,
  MessageCircleQuestionIcon,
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
  pending: { tone: "text-muted-foreground", Icon: Spinner },
  running: { tone: "text-primary", Icon: Spinner },
  success: { tone: "text-success", Icon: CheckCircle2 },
  input_required: { tone: "text-warning", Icon: MessageCircleQuestionIcon },
  answered: { tone: "text-muted-foreground", Icon: MessageCircleQuestionIcon },
  failed: { tone: "text-destructive", Icon: XCircle },
  timeout: { tone: "text-warning", Icon: Clock },
  cancelled: { tone: "text-muted-foreground", Icon: Ban },
};

/** A status newer than this page: the glyph may be all that is drawn of it. */
const UNKNOWN: StatusGlyph = { tone: "text-muted-foreground", Icon: CircleHelp };

/**
 * The glyph of a run status, in the theme's semantic tone: a spinner while the
 * run is going, a distinct icon per way it ended.
 */
export function RunStatusIcon({ status, className }: { status: string; className?: string }) {
  const { tone, Icon } = (GLYPH as Partial<Record<string, StatusGlyph>>)[status] ?? UNKNOWN;
  return <Icon className={cn(tone, className)} />;
}
