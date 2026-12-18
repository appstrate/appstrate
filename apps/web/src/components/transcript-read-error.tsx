// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { TriangleAlert } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { EmptyState } from "./page-states";
import { errorDetail } from "../lib/mutation-error";

/**
 * A transcript that could not be read in full, with the way to read it again. Alone while nothing
 * was read; as a line above the entries held otherwise, so a part never reads as the whole.
 */
export function TranscriptReadError({
  error,
  onRetry,
  partial,
  compact,
}: {
  error: unknown;
  onRetry: () => void;
  /** Some entries were read: the failure is a line above them. */
  partial: boolean;
  compact?: boolean;
}) {
  const { t } = useTranslation(["agents", "common"]);
  if (partial) {
    return (
      <div
        role="alert"
        className="text-destructive bg-destructive/5 flex items-center gap-2 border-b px-3 py-2 text-sm"
      >
        <TriangleAlert aria-hidden className="size-4 shrink-0" />
        <span className="min-w-0 flex-1">{t("agents:log.partial")}</span>
        <Button variant="outline" size="sm" onClick={onRetry}>
          {t("common:btn.retry")}
        </Button>
      </div>
    );
  }
  return (
    <EmptyState
      message={t("common:error.generic")}
      hint={errorDetail(error)}
      icon={TriangleAlert}
      tone="danger"
      compact={compact}
    >
      <Button variant="outline" size="sm" onClick={onRetry}>
        {t("common:btn.retry")}
      </Button>
    </EmptyState>
  );
}
