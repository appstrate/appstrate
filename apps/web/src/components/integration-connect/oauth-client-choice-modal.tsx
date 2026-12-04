// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@appstrate/ui/components/select";
import { FieldLabel } from "@appstrate/ui/components/field";
import { FormModal } from "../form-modal";
import {
  clientChoiceRef,
  selectedClientChoice,
  type ClientChoiceOptions,
} from "../../lib/integration-client-choice";
import { clientChoiceLabel } from "../../lib/integration-clients";

/**
 * The step before the hosted popup for someone who manages the target's OAuth clients: which client
 * mints the connection, the default preselected. `onContinue` runs in the submit's click, where the
 * popup may open; it receives the reference to send, none when the default is kept. Mount it while
 * open.
 */
export function OAuthClientChoiceModal({
  options,
  onContinue,
  onClose,
}: {
  options: ClientChoiceOptions;
  onContinue: (clientRef: string | undefined) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation("settings");
  const [picked, setPicked] = useState<string | null>(null);
  const selected = selectedClientChoice(options, picked);
  return (
    <FormModal
      onClose={onClose}
      title={t("integration.clientChoice.title")}
      submitLabel={t("integration.clientChoice.continue")}
      submitTestId="oauth-client-choice-continue"
      onSubmit={(e) => {
        e.preventDefault();
        onContinue(clientChoiceRef(selected, options.defaultRef));
      }}
    >
      <OAuthClientChoiceField options={options} selected={selected} onChange={setPicked} />
    </FormModal>
  );
}

/** Which client mints the connection: also asked beside the scopes when the auth has a catalog. */
export function OAuthClientChoiceField({
  options,
  selected,
  onChange,
}: {
  options: ClientChoiceOptions;
  selected: string;
  onChange: (clientRef: string) => void;
}) {
  const { t } = useTranslation("settings");
  const choices = options.choices.map((choice) => ({
    ...choice,
    label: clientChoiceLabel(choice, t),
  }));
  const chosen = choices.find((choice) => choice.clientRef === selected);
  return (
    <div className="flex flex-col gap-2">
      <FieldLabel htmlFor="oauth-client-choice">{t("integration.clientChoice.label")}</FieldLabel>
      <Select
        value={selected}
        onValueChange={(value) => value && onChange(value)}
        items={Object.fromEntries(choices.map((choice) => [choice.clientRef, choice.label]))}
      >
        <SelectTrigger id="oauth-client-choice" data-testid="oauth-client-choice">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {choices.map((choice) => (
            <SelectItem key={choice.clientRef} value={choice.clientRef}>
              {choice.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p className="text-muted-foreground text-xs">{t("integration.clientChoice.hint")}</p>
      {chosen?.level === "space" && (
        <p className="text-muted-foreground text-xs" data-testid="oauth-client-choice-space-note">
          {t("integration.clientChoice.spaceClientStays")}
        </p>
      )}
    </div>
  );
}
