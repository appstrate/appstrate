// SPDX-License-Identifier: Apache-2.0

// The deed and state of a Découvrir card: add the package to the working space, or say it is
// added; in « Tous les espaces », « Gérer l'accès… » beside the team spaces holding it.

import { useTranslation } from "react-i18next";
import { Check, Plus } from "lucide-react";
import { Badge } from "@appstrate/ui/components/badge";
import { Button } from "@appstrate/ui/components/button";

/** The button's height and type: the state takes the same, so a card does not jump on a click. */
const SLOT = "h-7 gap-1 px-2 text-xs";

function Added({ label }: { label: string }) {
  return (
    <Badge variant="success" className={`${SLOT} rounded-md font-medium`}>
      <Check className="size-3.5" aria-hidden />
      {label}
    </Badge>
  );
}

export type AddState =
  /** With a working space: it runs there, the reader may add it there, or neither. */
  | { space: "added" | "addable" | null }
  /** In « Tous les espaces »: `"all"` team spaces, those created later included, or how many. */
  | { reach: "all" | number };

export function CatalogueAddButton({
  state,
  busy,
  onAdd,
  onOpenAudience,
}: {
  state: AddState;
  busy: boolean;
  onAdd: () => void;
  /** Opens « Accès » in « Tous les espaces »; absent when not the reader's. */
  onOpenAudience?: () => void;
}) {
  const { t } = useTranslation("settings");

  if ("space" in state) {
    if (state.space === "added") return <Added label={t("catalogue.added")} />;
    if (state.space === null) return null;
    return (
      <Button size="sm" variant="outline" className={SLOT} disabled={busy} onClick={onAdd}>
        <Plus aria-hidden />
        {t("common:btn.add")}
      </Button>
    );
  }

  const { reach } = state;
  const label =
    reach === "all"
      ? t("catalogue.addedAllTeams")
      : reach > 0
        ? t("catalogue.addedCount", { count: reach })
        : undefined;
  if (!onOpenAudience) return label ? <Added label={label} /> : null;
  return (
    <Button size="sm" variant="outline" className={SLOT} onClick={onOpenAudience}>
      {t("packages.access")}
      {label && (
        <>
          <span aria-hidden className="text-success flex items-center gap-0.5 tabular-nums">
            <Check />
            {reach === "all" ? t("catalogue.allTeamsShort") : reach}
          </span>
          <span className="sr-only">{label}</span>
        </>
      )}
    </Button>
  );
}
