// SPDX-License-Identifier: Apache-2.0

// The table's « Installer la sélection »: the one catalogue deed that names a target space. Its
// picker starts empty and the reader's pick is the target; until one exists the button is disabled
// and the reason is written beside it, not left to a tooltip.

import { useId } from "react";
import { useTranslation } from "react-i18next";
import { ButtonGroup } from "@appstrate/ui/components/button-group";
import { PendingButton } from "@/components/app-ui/pending-button";
import { SpacePicker } from "./page-space-picker";

type PickerProps = Parameters<typeof SpacePicker>[0];

export function CatalogueBulkActivate({
  count,
  spaces,
  target,
  onPick,
  pending,
  onActivate,
}: {
  /** The ticked rows that switch on in `target` (all ticked rows before a pick). */
  count: number;
  /** The spaces where part of the selection can be switched on. */
  spaces: PickerProps["spaces"];
  /** The space it installs into, `undefined` until the reader picks one. */
  target: PickerProps["space"];
  onPick: (spaceId: string) => void;
  pending: boolean;
  onActivate: () => void;
}) {
  const { t } = useTranslation("settings");
  const reasonId = useId();
  return (
    <div className="flex min-w-0 items-center gap-2">
      {!target && (
        <span id={reasonId} className="text-muted-foreground truncate text-xs">
          {t("catalogue.activateSelectionPickSpace")}
        </span>
      )}
      <ButtonGroup seamless>
        <PendingButton
          type="button"
          size="sm"
          pending={pending}
          disabled={!target}
          aria-describedby={target ? undefined : reasonId}
          onClick={onActivate}
        >
          {t("catalogue.activateSelection", { count })}
        </PendingButton>
        <SpacePicker spaces={spaces} space={target} onPick={onPick} />
      </ButtonGroup>
    </div>
  );
}
