// SPDX-License-Identifier: Apache-2.0

// A Découvrir card's footer control, the same whatever scope the reader last worked in (the
// catalogue is an organization page): « Gérer l'accès… », which decides every space at once, with
// a check when the package runs in at least one space the reader sees; the check alone for a reader
// the dialog is not open to; nothing when neither.

import { useTranslation } from "react-i18next";
import { Check } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";

export function CatalogueCardAccess({
  active,
  onOpenAudience,
}: {
  /** Runs in at least one space the reader sees, theirs included. */
  active: boolean;
  /** Opens « Accès »; absent when not the reader's to open. */
  onOpenAudience?: () => void;
}) {
  const { t } = useTranslation("settings");
  const check = active && (
    <span className="text-success flex items-center">
      <Check className="size-4" aria-hidden />
      <span className="sr-only">{t("catalogue.activeSomewhere")}</span>
    </span>
  );
  if (!onOpenAudience) return check || null;
  return (
    <Button size="sm" variant="outline" className="h-7 gap-1 px-2 text-xs" onClick={onOpenAudience}>
      {t("packages.access")}
      {check}
    </Button>
  );
}
