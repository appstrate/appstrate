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
import {
  PACKAGE_LEVELS,
  useResetOrgPackageSettings,
  type PackageKind,
} from "../../hooks/use-org-package-settings";
import {
  overrideRows,
  resetAll,
  type OverrideRow,
  type OverridesReset,
  type ResetTarget,
  type SpaceValueOverride,
} from "../../lib/setting-level";

/** {@link OverridesPill} of one organization setting of `packageId`, reset by `POST …/settings/reset`. */
export function SettingOverridesPill({
  packageId,
  target,
  ...pill
}: Omit<OverridesPillProps<unknown>, "reset"> & { packageId: string; target: ResetTarget }) {
  const reset = useResetOrgPackageSettings(packageId, pill.type, target);
  return <OverridesPill {...pill} reset={reset} />;
}

interface OverridesPillProps<T> {
  type: PackageKind;
  overrides: readonly SpaceValueOverride<T>[];
  /** What a space following the organization gets: its value (`null`: none), and that value's name. */
  organization: { value: T | null; label: string };
  /** A space's own value, named as the setting names its values. */
  format: (value: T) => string;
  same?: (a: T, b: T | null) => boolean;
  summaryKey?: string;
  reset: OverridesReset;
  /**
   * What returning a space to the organization's value does beyond it, from that value and the
   * space's own (`null`: nothing): its « Rétablir » then asks first, saying it.
   */
  consequence?: (organization: T | null, own: T) => string | null;
}

/**
 * Under a setting of « Tous les espaces », the spaces setting their own value: a pill (their tiles,
 * « Réécrit dans N espaces ») opening a popover where each can be returned to the organization's
 * value, or all at once after a confirmation; one space too when its reset has a `consequence`.
 */
export function OverridesPill<T>({
  type,
  overrides,
  organization,
  format,
  same,
  summaryKey = "levelOverrides.overriddenIn",
  reset,
  consequence,
}: OverridesPillProps<T>) {
  const { t, i18n } = useTranslation("settings");
  const [open, setOpen] = useState(false);
  // The confirmation open: of one space's « Rétablir », or of « Rétablir partout » (`null`).
  const [confirming, setConfirming] = useState<{ spaceId: string | null } | null>(null);
  const spaces = useSpacesOf(overrides.map((space) => space.id));
  const rows = overrideRows(overrides, organization.value, format, same);
  /** The distinct consequences of resetting `spaceIds`, in their order. */
  const consequencesOf = (spaceIds: readonly string[]) => [
    ...new Set(
      overrides
        .filter((space) => spaceIds.includes(space.id))
        .map((space) => consequence?.(organization.value, space.value))
        .filter((sentence) => sentence != null),
    ),
  ];
  const one = rows.find((row) => row.id === confirming?.spaceId);
  // A space gone from the list meanwhile closes its confirmation: never widened to every space.
  const confirmed =
    confirming &&
    (confirming.spaceId === null || one) &&
    resetAll(t, i18n.language, one ? [one] : rows, organization.label);
  const ask = (spaceId: string | null) => {
    setOpen(false);
    setConfirming({ spaceId });
  };

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <Button
              variant="outline"
              size="sm"
              className="desktop-pointer:h-7 h-11 gap-1.5 rounded-full px-2 text-xs font-normal"
              data-testid="overrides-pill"
            />
          }
        >
          <SpaceTileStack spaces={spaces} max={3} />
          {t(summaryKey, { count: overrides.length })}
        </PopoverTrigger>
        <PopoverContent className="w-80 p-0" align="start">
          <OverridesPopoverBody
            type={type}
            organization={organization.label}
            rows={rows}
            pending={reset.pendingIds}
            onReset={(spaceId) =>
              consequencesOf([spaceId]).length > 0 ? ask(spaceId) : reset.reset([spaceId])
            }
            onResetAll={() => ask(null)}
          />
        </PopoverContent>
      </Popover>
      {confirmed && (
        <ConfirmModal
          open
          onClose={() => setConfirming(null)}
          onConfirm={() => reset.reset(confirmed.ids, () => setConfirming(null))}
          title={
            one
              ? t("levelOverrides.resetIn", { space: one.name })
              : t("levelOverrides.resetAllTitle", { count: confirmed.ids.length })
          }
          description={[confirmed.description, ...consequencesOf(confirmed.ids)].join(" ")}
          confirmLabel={t("levelOverrides.reset")}
          isPending={reset.pendingIds !== null}
        />
      )}
    </>
  );
}

/**
 * The popover's content: the organization's value, then each space with its own and « Rétablir »
 * (« Verrouillé dans cet espace » on a field the space locks, « Lecture seule » with its reason
 * where the caller may not configure the type), then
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
                className="desktop-pointer:h-7 h-11 shrink-0 px-2 text-xs"
                aria-label={t("levelOverrides.resetIn", { space: row.name })}
                pending={pending?.length === 1 && pending[0] === row.id}
                disabled={pending !== null}
                onClick={() => onReset(row.id)}
              >
                {t("levelOverrides.reset")}
              </PendingButton>
            ) : row.locked ? (
              <span className="text-muted-foreground shrink-0 text-xs">
                {t("levelOverrides.locked")}
              </span>
            ) : (
              <DisabledReasonTooltip reason={t(PACKAGE_LEVELS[type].readOnlyReason)}>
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
            className="desktop-pointer:h-8 h-11 w-full text-xs"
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
