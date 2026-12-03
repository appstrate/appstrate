// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { cn } from "@appstrate/ui/cn";
import { SpaceNameOf } from "../space-name";
import { useOverviewMode } from "../../hooks/use-overview-mode";
import type { SpaceEntry } from "../../hooks/use-space-entry";

/**
 * Under an organization field, ONLY when some space replaces it: « Remplacé dans N espaces », then
 * each of those spaces with its own value (`OverrideItem`). Absent when none does.
 */
export function OverriddenIn({
  testId,
  count,
  afterSettingRow = false,
  children,
}: {
  testId: string;
  count: number;
  /** Directly under a `SettingRow`: its bottom padding would detach the line from the field it is about. */
  afterSettingRow?: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation("settings");
  if (count === 0) return null;
  return (
    <div
      className={cn("flex flex-col gap-1 text-xs", afterSettingRow ? "-mt-5 mb-6" : "mt-2")}
      data-testid={testId}
    >
      <p className="text-muted-foreground">{t("packageOrg.overridden", { count })}</p>
      <ul className="flex flex-col gap-1">{children}</ul>
    </div>
  );
}

/**
 * One space that replaces the field: its name, its own `value`, then « Revenir à l’organisation »
 * (clears what the space sets) and, quietly, « Ouvrir l’espace » (to edit it there). Both are
 * offered only where the caller may configure in that space (`entry.offered`); opening it leaves
 * « Tous les espaces », or the space's own fields would not be the ones shown.
 */
export function OverrideItem({
  spaceId,
  value,
  entry,
  onRevert,
  reverting,
}: {
  spaceId: string;
  value: ReactNode;
  /** The space as an entry point: `useAgentSpaceAction` / `useIntegrationSpaceAction` among `[spaceId]`. */
  entry: SpaceEntry;
  onRevert: () => void;
  reverting: boolean;
}) {
  const { t } = useTranslation("settings");
  const { choose } = useOverviewMode();
  return (
    <li
      className="flex flex-wrap items-center gap-x-3 gap-y-1"
      data-testid={`org-override-${spaceId}`}
    >
      <SpaceNameOf spaceId={spaceId} />
      <span className="text-muted-foreground min-w-0 truncate">{value}</span>
      {entry.offered && (
        <span className="flex items-center gap-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={reverting || entry.entering}
            onClick={onRevert}
          >
            {t("packageOrg.revert")}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={reverting || entry.entering}
            onClick={() => entry.run(() => choose(false))}
          >
            {t("packageOrg.open")}
          </Button>
        </span>
      )}
    </li>
  );
}
