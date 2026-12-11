// SPDX-License-Identifier: Apache-2.0

import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { PackageKind } from "../../hooks/use-org-package-settings";
import {
  inheritedName,
  organizationValueNote,
  type ResetTarget,
  type SettingLevel,
  type SpaceOverride,
} from "../../lib/setting-level";
import { ConfirmModal } from "../confirm-modal";
import { SettingOverridesPill } from "./overrides-pill";

/**
 * A setting's note against the other level. At the organization's: the overrides pill, null
 * without overrides, so the slot draws no empty line. In a space setting its own: the
 * organization's value (`organizationValueNote`) with « Rétablir » (`onReset`, absent for a reader
 * who may not write, or on a field the space locks).
 */
// eslint-disable-next-line react-refresh/only-export-components -- the note's one placement rule
export function levelNote(
  t: TFunction,
  level: SettingLevel,
  note: {
    packageId: string;
    type: PackageKind;
    target: ResetTarget;
    /** At the organization's level, the spaces setting their own value. */
    overrides: readonly SpaceOverride[];
    /** The level's value: the organization's saved one, or the space's own as edited. */
    value: unknown;
    /** Its fallback: the default at the organization's level, the organization's in a space. */
    inherited: unknown;
    /** Names a value as the setting names values. */
    format: (value: unknown) => string;
    same?: (a: unknown, b: unknown) => boolean;
    /** The pill's count, `levelOverrides.overriddenIn` by default. */
    summaryKey?: string;
    onReset?: () => void;
    pending?: boolean;
  },
): ReactNode {
  const name = (value: unknown) => (value == null ? null : note.format(value));
  if (level === "organization") {
    if (note.overrides.length === 0) return null;
    const organization = note.value ?? note.inherited;
    return (
      <SettingOverridesPill
        packageId={note.packageId}
        type={note.type}
        target={note.target}
        overrides={note.overrides}
        organization={{ value: organization, label: inheritedName(t, name(organization)) }}
        format={note.format}
        same={note.same}
        summaryKey={note.summaryKey}
      />
    );
  }
  const text = organizationValueNote(t, {
    own: note.value,
    inherited: note.inherited,
    inheritedLabel: name(note.inherited),
    same: note.same,
  });
  return (
    text && <OrganizationValueNote text={text} onReset={note.onReset} disabled={note.pending} />
  );
}

/**
 * Under a setting a space sets itself: the organization's value, then « Rétablir », which does
 * what picking the inherit option does (`onReset`, handed what closes its confirmation). With a
 * `consequence` (what the reset does beyond the value) « Rétablir » asks first.
 */
export function OrganizationValueNote({
  text,
  onReset,
  disabled,
  consequence,
}: {
  text: string;
  onReset?: (done: () => void) => void;
  disabled?: boolean;
  consequence?: string | null;
}) {
  const { t } = useTranslation("settings");
  const [confirming, setConfirming] = useState(false);
  const close = () => setConfirming(false);
  return (
    <span data-testid="organization-value-note">
      {text}
      {onReset && (
        <>
          {" · "}
          <button
            type="button"
            className="text-foreground focus-visible:ring-ring desktop-pointer:h-auto inline-flex h-11 items-center rounded-sm font-medium underline-offset-2 outline-none hover:underline focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50"
            disabled={disabled}
            onClick={() => (consequence ? setConfirming(true) : onReset(() => {}))}
            data-testid="organization-value-reset"
          >
            {t("levelOverrides.reset")}
          </button>
          {consequence && confirming && (
            <ConfirmModal
              open
              onClose={close}
              onConfirm={() => onReset(close)}
              title={t("levelOverrides.resetHereTitle")}
              description={consequence}
              confirmLabel={t("levelOverrides.reset")}
              isPending={disabled}
            />
          )}
        </>
      )}
    </span>
  );
}
