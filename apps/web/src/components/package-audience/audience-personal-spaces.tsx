// SPDX-License-Identifier: Apache-2.0

/**
 * « Dans les espaces personnels »: which personal spaces the offer reaches, nobody, the
 * organization's owners and admins, or every member, and one line saying where the chosen one
 * runs. Personal spaces are never listed one by one: only the offer reaches them. Drawn as a
 * segmented `ToggleGroup`, announced as the one choice it is: a radio group (the toggles' own
 * `aria-pressed` would read as three independent switches).
 */

import { useId } from "react";
import { useTranslation } from "react-i18next";
import { ToggleGroup, ToggleGroupItem } from "@appstrate/ui/components/toggle-group";
import {
  PERSONAL_SPACES,
  PERSONAL_SPACES_KEYS,
  type PersonalSpacesChoice,
} from "../../lib/org-offer-change";

export function AudiencePersonalSpaces({
  value,
  onValueChange,
  disabled,
  unavailable,
}: {
  value: PersonalSpacesChoice;
  onValueChange: (value: PersonalSpacesChoice) => void;
  disabled?: boolean;
  /** A choice that cannot serve, with why (an activation from a personal space refuses « Personne »). */
  unavailable?: { choice: PersonalSpacesChoice; reason: string };
}) {
  const { t } = useTranslation("settings");
  const labelId = useId();
  const helpId = useId();
  const reasonId = useId();
  return (
    <section className="flex flex-col gap-2">
      <h3 id={labelId} className="text-sm font-medium">
        {t("audience.personal.title")}
      </h3>
      <ToggleGroup<PersonalSpacesChoice>
        variant="outline"
        role="radiogroup"
        aria-labelledby={labelId}
        aria-describedby={helpId}
        className="grid grid-cols-3"
        value={[value]}
        onValueChange={([next]) => next && onValueChange(next)}
        disabled={disabled}
      >
        {PERSONAL_SPACES.map((choice) => (
          <ToggleGroupItem
            key={choice}
            value={choice}
            role="radio"
            aria-checked={choice === value}
            aria-pressed={undefined}
            disabled={unavailable?.choice === choice}
            aria-describedby={unavailable?.choice === choice ? reasonId : undefined}
            data-testid={`audience-personal-${choice}`}
          >
            {t(PERSONAL_SPACES_KEYS[choice].label)}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <p id={helpId} className="text-muted-foreground text-xs">
        {t(PERSONAL_SPACES_KEYS[value].help)}
      </p>
      {unavailable && (
        <p id={reasonId} className="text-muted-foreground text-xs">
          {unavailable.reason}
        </p>
      )}
    </section>
  );
}
