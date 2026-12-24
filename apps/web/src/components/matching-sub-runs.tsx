// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { GitBranch } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { cn } from "@appstrate/ui/cn";

/**
 * Above a list of roots: the filters also match `count` lines of sub-runs (`null`: they could not be
 * counted), which only the flat list shows.
 */
export function MatchingSubRuns({ count, onShow }: { count: number | null; onShow: () => void }) {
  const { t } = useTranslation("agents");
  const some = count !== 0;
  return (
    <div
      className={cn(
        some && "bg-card mb-3 flex items-center gap-3 rounded-lg border py-2 pr-2 pl-3 text-sm",
      )}
    >
      {some && <GitBranch size={14} className="text-muted-foreground shrink-0" aria-hidden />}
      {/* Mounted while empty: a screen reader announces what a live region receives. */}
      <p role="status" className="min-w-0 flex-1">
        {some &&
          (count === null ? t("runs.maybeMatchingSubRuns") : t("runs.matchingSubRuns", { count }))}
      </p>
      {some && (
        <Button variant="outline" size="sm" className="shrink-0" onClick={onShow}>
          {t("runs.showSubRuns")}
        </Button>
      )}
    </div>
  );
}
