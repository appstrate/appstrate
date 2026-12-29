// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { TriangleAlert } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { EmptyState } from "./page-states";
import { transcriptReadHint } from "../lib/transcript-read-hint";

/**
 * A transcript that could not be read in full, with the way to read it again. Alone while nothing
 * was read; as a line above the entries held otherwise, so a part never reads as the whole. It
 * stays while a retry runs, its button off, until the transcript is read.
 */
export function TranscriptReadError({
  error,
  retry,
  partial = false,
  retrying = false,
  compact,
}: {
  error: unknown;
  retry: () => void;
  /** Some entries were read: the failure is a line above them. */
  partial?: boolean;
  /** A retry is under way. */
  retrying?: boolean;
  compact?: boolean;
}) {
  const { t } = useTranslation(["agents", "common"]);
  const again = (
    <Button variant="outline" size="sm" onClick={retry} disabled={retrying} aria-busy={retrying}>
      {t("common:btn.retry")}
    </Button>
  );
  if (partial) {
    return (
      <div
        role="alert"
        className="text-destructive bg-destructive/5 flex items-center gap-2 border-b px-3 py-2 text-sm"
      >
        <TriangleAlert aria-hidden className="size-4 shrink-0" />
        <span className="min-w-0 flex-1">{t("agents:log.partial")}</span>
        {again}
      </div>
    );
  }
  return (
    <EmptyState
      message={t("common:error.generic")}
      hint={transcriptReadHint(error)}
      icon={TriangleAlert}
      tone="danger"
      compact={compact}
    >
      {again}
    </EmptyState>
  );
}
