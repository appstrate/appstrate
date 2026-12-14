// SPDX-License-Identifier: Apache-2.0

// The table's « Installer la sélection »: a plain button. The space it installs into is asked at
// the click, in a separate step, when the selection would switch on in several (`org-catalogue`).

import { useTranslation } from "react-i18next";
import { PendingButton } from "@/components/app-ui/pending-button";

export function CatalogueBulkActivate({
  count,
  pending,
  onActivate,
}: {
  /** The ticked rows that switch on in at least one space. */
  count: number;
  pending: boolean;
  onActivate: () => void;
}) {
  const { t } = useTranslation("settings");
  return (
    <PendingButton
      type="button"
      size="sm"
      pending={pending}
      disabled={count === 0}
      onClick={onActivate}
    >
      {t("catalogue.activateSelection", { count })}
    </PendingButton>
  );
}
