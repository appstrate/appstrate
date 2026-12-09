// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { Popover, PopoverContent, PopoverTrigger } from "@appstrate/ui/components/popover";
import { PendingButton } from "@/components/app-ui/pending-button";
import { ConfirmModal } from "../confirm-modal";
import { DisabledReasonTooltip } from "../disabled-reason-tooltip";
import { SpaceNameOf, SpaceTileStack } from "../space-name";
import { useSpacesOf } from "../../hooks/use-spaces";
import { useResetOrgPackageSettings } from "../../hooks/use-org-package-settings";
import {
  overrideRows,
  resetAllDescription,
  resettableIds,
  type OverrideRow,
  type ResetTarget,
  type SpaceOverride,
} from "../../lib/setting-level";

type PackageKind = "agent" | "integration";

/** Why a space reads « Lecture seule »: the caller lacks the type's configure right there. */
const READ_ONLY_REASON = {
  agent: "levelOverrides.readOnlyReason.agent",
  integration: "levelOverrides.readOnlyReason.integration",
} as const;

/**
 * Under a setting of « Tous les espaces », the spaces setting their own value: a pill (their tiles,
 * « Réécrit dans N espaces ») opening a popover where each can be returned to the organization's
 * value, or all at once after a confirmation. Placed through `overridesNote`, which draws nothing
 * without overrides.
 */
export function OverridesPill({
  packageId,
  type,
  target,
  overrides,
  organization,
  format,
  same,
}: {
  packageId: string;
  type: PackageKind;
  target: ResetTarget;
  overrides: readonly SpaceOverride[];
  /** What a space following the organization gets: its value, and that value's name. */
  organization: { value: unknown; label: string };
  /** A space's own value, named as the setting names its values. */
  format: (value: unknown) => string;
  same?: (a: unknown, b: unknown) => boolean;
}) {
  const { t, i18n } = useTranslation("settings");
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const reset = useResetOrgPackageSettings(packageId, type);
  const spaces = useSpacesOf(overrides.map((space) => space.id));
  const rows = overrideRows(overrides, organization.value, format, same);
  const resettable = resettableIds(rows);
  const summary = t(
    target.setting === "block_user_connections"
      ? "levelOverrides.blockedIn"
      : "levelOverrides.overriddenIn",
    { count: overrides.length },
  );

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <Button
              variant="outline"
              size="sm"
              className="h-7 gap-1.5 rounded-full px-2 text-xs font-normal"
              data-testid="overrides-pill"
            />
          }
        >
          <SpaceTileStack spaces={spaces} max={3} />
          {summary}
        </PopoverTrigger>
        <PopoverContent className="w-80 p-0" align="start">
          <OverridesPopoverBody
            type={type}
            organization={organization.label}
            rows={rows}
            pending={reset.pendingIds}
            onReset={(spaceId) => reset.reset(target, [spaceId])}
            onResetAll={() => {
              setOpen(false);
              setConfirming(true);
            }}
          />
        </PopoverContent>
      </Popover>
      {confirming && (
        <ConfirmModal
          open
          onClose={() => setConfirming(false)}
          onConfirm={() => reset.reset(target, resettable, () => setConfirming(false))}
          title={t("levelOverrides.resetAllTitle", { count: resettable.length })}
          description={resetAllDescription(t, i18n.language, rows, organization.label)}
          confirmLabel={t("levelOverrides.reset")}
          isPending={reset.isPending}
        />
      )}
    </>
  );
}

/**
 * The popover's content: the organization's value, then each space with its own and « Rétablir »
 * (« Lecture seule » with its reason where the caller may not configure the type), then
 * « Rétablir partout » when one space at least can be reset. `pending`: the spaces being reset.
 */
export function OverridesPopoverBody({
  type,
  organization,
  rows,
  pending,
  onReset,
  onResetAll,
}: {
  type: PackageKind;
  organization: string;
  rows: readonly OverrideRow[];
  pending: readonly string[] | null;
  onReset: (spaceId: string) => void;
  onResetAll: () => void;
}) {
  const { t } = useTranslation(["settings", "agents"]);
  return (
    <div className="flex flex-col" data-testid="overrides-popover">
      <p className="border-b px-3 py-2.5 text-sm font-medium">
        {t("detail.configuration.organizationValue", { ns: "agents", name: organization })}
      </p>
      <ul className="flex max-h-72 flex-col overflow-y-auto py-1">
        {rows.map((row) => (
          <li
            key={row.id}
            className="flex min-h-11 items-center justify-between gap-3 px-3 py-1.5"
            data-testid={`override-row-${row.id}`}
          >
            <div className="min-w-0">
              <SpaceNameOf spaceId={row.id} fallback={row.name} className="text-sm" />
              <p className="text-muted-foreground truncate text-xs" title={row.label}>
                {row.sameAsOrganization ? t("levelOverrides.sameAsOrganization") : row.label}
              </p>
            </div>
            {row.canReset ? (
              <PendingButton
                variant="ghost"
                size="sm"
                className="h-7 shrink-0 px-2 text-xs"
                aria-label={t("levelOverrides.resetIn", { space: row.name })}
                pending={pending?.length === 1 && pending[0] === row.id}
                disabled={pending !== null}
                onClick={() => onReset(row.id)}
              >
                {t("levelOverrides.reset")}
              </PendingButton>
            ) : (
              <DisabledReasonTooltip reason={t(READ_ONLY_REASON[type])}>
                <span className="text-muted-foreground shrink-0 text-xs">
                  {t("levelOverrides.readOnly")}
                </span>
              </DisabledReasonTooltip>
            )}
          </li>
        ))}
      </ul>
      {rows.some((row) => row.canReset) && (
        <div className="border-t p-2">
          <Button
            variant="ghost"
            size="sm"
            className="h-8 w-full text-xs"
            disabled={pending !== null}
            onClick={onResetAll}
            data-testid="overrides-reset-all"
          >
            {t("levelOverrides.resetAll")}
          </Button>
        </div>
      )}
    </div>
  );
}
