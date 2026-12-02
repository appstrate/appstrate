// SPDX-License-Identifier: Apache-2.0

/**
 * « Whose OAuth client »: adopt one the platform provides, or register the admin's own. Shown only
 * when the platform offers at least one for the auth, and says what adopting costs.
 */

import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Building2, KeyRound, type LucideIcon } from "lucide-react";
import {
  FieldDescription,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@appstrate/ui/components/field";
import { RadioGroup, RadioGroupItem } from "@appstrate/ui/components/radio-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@appstrate/ui/components/select";

export type ClientSource = "platform" | "own";

const OPTIONS = [
  {
    value: "platform",
    icon: Building2,
    label: "integration.oauthClient.source.platform.label",
    description: "integration.oauthClient.source.platform.description",
    notes: [
      "integration.oauthClient.source.platform.quota",
      "integration.oauthClient.source.platform.consent",
    ],
  },
  {
    value: "own",
    icon: KeyRound,
    label: "integration.oauthClient.source.own.label",
    description: "integration.oauthClient.source.own.description",
    notes: [],
  },
] as const satisfies readonly {
  value: ClientSource;
  icon: LucideIcon;
  label: string;
  description: string;
  notes: readonly string[];
}[];

export function ClientSourceOptions({
  authKey,
  value,
  onValueChange,
  systemClientRefs,
  systemClientRef,
  onSystemClientRefChange,
  disabled,
}: {
  authKey: string;
  value: ClientSource;
  onValueChange: (value: ClientSource) => void;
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
        {t("integration.oauthClient.source.legend")}
      </FieldLegend>
      <RadioGroup
        value={value}
        disabled={disabled}
        onValueChange={(next) => onValueChange(next as ClientSource)}
        className="grid-cols-1 gap-3 @sm:grid-cols-2"
      >
        {OPTIONS.map(({ value: source, icon: Icon, label, description, notes }) => {
          const id = `${idPrefix}-client-source-${source}`;
          return (
            <FieldLabel
              key={source}
              htmlFor={id}
              className="group/tile hover:bg-muted/40 relative w-full flex-col items-start gap-3 rounded-lg border p-4 transition-colors"
              data-testid={`oauth-client-source-${source}-${authKey}`}
            >
              <RadioGroupItem value={source} id={id} className="absolute top-4 right-4" />
              <span
                aria-hidden="true"
                className="bg-muted text-muted-foreground group-has-data-checked/tile:bg-primary/10 group-has-data-checked/tile:text-primary flex size-9 items-center justify-center rounded-md transition-colors"
              >
                <Icon className="size-5" />
              </span>
              <span className="flex flex-col gap-1 pr-6">
                <span className="text-foreground text-sm leading-snug font-medium">{t(label)}</span>
                <FieldDescription className="text-xs">{t(description)}</FieldDescription>
              </span>
              {notes.length > 0 && (
                <ul className="flex list-disc flex-col gap-1 pl-4">
                  {notes.map((note) => (
                    <li key={note} className="text-muted-foreground text-xs font-normal">
                      {t(note)}
                    </li>
                  ))}
                </ul>
              )}
            </FieldLabel>
          );
        })}
      </RadioGroup>
      {value === "platform" && systemClientRefs.length > 1 && (
        <div className="flex flex-col gap-1.5">
          <FieldLabel htmlFor={`${idPrefix}-system-client`}>
            {t("integration.oauthClient.source.platform.select")}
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
