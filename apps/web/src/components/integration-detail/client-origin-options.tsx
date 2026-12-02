// SPDX-License-Identifier: Apache-2.0

/**
 * « Whose OAuth client »: adopt one the platform provides, or register the admin's own. Shown only
 * when the platform offers at least one for the auth, and says what adopting costs.
 */

import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Building2, KeyRound, type LucideIcon } from "lucide-react";
import { FieldLabel, FieldLegend, FieldSet } from "@appstrate/ui/components/field";
import { RadioGroup } from "@appstrate/ui/components/radio-group";
import { ChoiceTile } from "../app-ui/choice-tile";
import type { ClientOrigin } from "../../lib/integration-clients";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@appstrate/ui/components/select";

const OPTIONS = [
  {
    value: "platform",
    icon: Building2,
    label: "integration.oauthClient.origin.platform.label",
    description: "integration.oauthClient.origin.platform.description",
    notes: [
      "integration.oauthClient.origin.platform.quota",
      "integration.oauthClient.origin.platform.consent",
    ],
  },
  {
    value: "own",
    icon: KeyRound,
    label: "integration.oauthClient.origin.own.label",
    description: "integration.oauthClient.origin.own.description",
    notes: [],
  },
] as const satisfies readonly {
  value: ClientOrigin;
  icon: LucideIcon;
  label: string;
  description: string;
  notes: readonly string[];
}[];

export function ClientOriginOptions({
  authKey,
  value,
  onValueChange,
  systemClientRefs,
  systemClientRef,
  onSystemClientRefChange,
  disabled,
}: {
  authKey: string;
  value: ClientOrigin;
  onValueChange: (value: ClientOrigin) => void;
  /** The platform clients on offer; none renders nothing, the selector appears from two. */
  systemClientRefs: readonly string[];
  systemClientRef: string;
  onSystemClientRefChange: (ref: string) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation("settings");
  const idPrefix = useId();
  if (systemClientRefs.length === 0) return null;
  return (
    <FieldSet className="@container gap-3 sm:col-span-2" disabled={disabled}>
      <FieldLegend variant="label" className="sr-only">
        {t("integration.oauthClient.origin.legend")}
      </FieldLegend>
      <RadioGroup
        value={value}
        disabled={disabled}
        onValueChange={(next) => onValueChange(next as ClientOrigin)}
        className="grid-cols-1 gap-3 @sm:grid-cols-2"
      >
        {OPTIONS.map(({ value: origin, icon: Icon, label, description, notes }) => {
          const id = `${idPrefix}-client-origin-${origin}`;
          return (
            <ChoiceTile
              key={origin}
              id={id}
              value={origin}
              icon={Icon}
              title={t(label)}
              description={t(description)}
              data-testid={`oauth-client-origin-${origin}-${authKey}`}
            >
              {notes.length > 0 && (
                <ul className="flex list-disc flex-col gap-1 pl-4">
                  {notes.map((note) => (
                    <li key={note} className="text-muted-foreground text-xs font-normal">
                      {t(note)}
                    </li>
                  ))}
                </ul>
              )}
            </ChoiceTile>
          );
        })}
      </RadioGroup>
      {value === "platform" && systemClientRefs.length > 1 && (
        <div className="flex flex-col gap-1.5">
          <FieldLabel htmlFor={`${idPrefix}-system-client`}>
            {t("integration.oauthClient.origin.platform.select")}
          </FieldLabel>
          <Select
            value={systemClientRef}
            onValueChange={(next) => onSystemClientRefChange(next)}
            items={Object.fromEntries(systemClientRefs.map((ref) => [ref, ref]))}
          >
            <SelectTrigger
              id={`${idPrefix}-system-client`}
              className="w-full"
              data-testid={`oauth-client-system-ref-${authKey}`}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {systemClientRefs.map((ref) => (
                <SelectItem key={ref} value={ref}>
                  {ref}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
    </FieldSet>
  );
}
