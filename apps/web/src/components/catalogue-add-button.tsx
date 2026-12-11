// SPDX-License-Identifier: Apache-2.0

// The deed and state of a Découvrir card, drawn in the card's footer row: add the package to the
// catalogue's space (a split button with the choice of space, as « Lancer dans… » is), or say it is
// added; with no space to add to, « Gérer l'accès… » with a check when it runs in a space.

import { useTranslation } from "react-i18next";
import { Check, Plus } from "lucide-react";
import { Badge } from "@appstrate/ui/components/badge";
import { Button } from "@appstrate/ui/components/button";
import { ButtonGroup } from "@appstrate/ui/components/button-group";
import { spaceLabel } from "../lib/space-label";
import type { AddState } from "../lib/catalogue-add";
import { SpacePicker } from "./page-space-picker";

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

/** The catalogue's space and the choice of another: the picker half of the split button. */
export interface AddSpaces {
  spaces: Parameters<typeof SpacePicker>[0]["spaces"];
  space: Parameters<typeof SpacePicker>[0]["space"];
  onPick: (spaceId: string) => void;
}

export function CatalogueAddButton({
  state,
  busy,
  onAdd,
  into,
  onOpenAudience,
}: {
  state: AddState;
  busy: boolean;
  onAdd: () => void;
  /** The space « Ajouter » acts in, and the others to choose: named by the button. */
  into?: AddSpaces;
  /** Opens « Accès » with no space to add to; absent when not the reader's. */
  onOpenAudience?: () => void;
}) {
  const { t } = useTranslation("settings");

  if ("space" in state) {
    if (state.space === "added") return <Added label={t("catalogue.added")} />;
    if (state.space === null) return null;
    const name = into?.space ? spaceLabel(into.space, t) : undefined;
    // A long space name shortens the label, never the card's footer row it sits in.
    const add = (
      <Button
        size="sm"
        variant="outline"
        className={`${SLOT} min-w-0`}
        disabled={busy}
        onClick={onAdd}
      >
        <Plus aria-hidden />
        <span className="truncate">
          {name ? t("catalogue.addTo", { space: name }) : t("common:btn.add")}
        </span>
      </Button>
    );
    if (!into) return add;
    return (
      <ButtonGroup seamless className="max-w-full min-w-0">
        {add}
        <SpacePicker
          spaces={into.spaces}
          space={into.space}
          onPick={into.onPick}
          className="h-7 px-1.5"
        />
      </ButtonGroup>
    );
  }

  const check = state.active && (
    <span className="text-success flex items-center">
      <Check className="size-4" aria-hidden />
      <span className="sr-only">{t("catalogue.activeSomewhere")}</span>
    </span>
  );
  if (!onOpenAudience) return check || null;
  return (
    <Button size="sm" variant="outline" className={SLOT} onClick={onOpenAudience}>
      {t("packages.access")}
      {check}
    </Button>
  );
}
