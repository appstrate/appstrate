// SPDX-License-Identifier: Apache-2.0

/**
 * « Quand le serveur ajoute ou modifie un outil »: the organization's rule for the tools nobody
 * decided on yet, three choices applied at once. On an open catalog (the manifest allows undeclared
 * tools) every listed tool is callable by the definition itself, so the rule has nothing to decide.
 */

import { useId } from "react";
import { useTranslation } from "react-i18next";
import { BookOpenCheck, Eye, ShieldCheck, type LucideIcon } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
import { Badge } from "@appstrate/ui/components/badge";
import { FieldLegend, FieldSet } from "@appstrate/ui/components/field";
import { RadioGroup } from "@appstrate/ui/components/radio-group";
import { ChoiceTile } from "../app-ui/choice-tile";
import type { ToolAdmission } from "../../lib/integration-tool-policy";

const CHOICES = [
  { value: "review", icon: ShieldCheck, recommended: true },
  { value: "read_only", icon: Eye, recommended: false },
  { value: "auto", icon: BookOpenCheck, recommended: false },
] as const satisfies readonly { value: ToolAdmission; icon: LucideIcon; recommended: boolean }[];

/** Each choice's title and consequence, spelled out so the locale audit sees every key. */
const CHOICE_KEYS: Record<ToolAdmission, { title: string; description: string }> = {
  review: {
    title: "integrationTools.rule.review.title",
    description: "integrationTools.rule.review.description",
  },
  read_only: {
    title: "integrationTools.rule.readOnly.title",
    description: "integrationTools.rule.readOnly.description",
  },
  auto: {
    title: "integrationTools.rule.auto.title",
    description: "integrationTools.rule.auto.description",
  },
};

export function ToolAdmissionRule({
  value,
  open,
  disabledReason,
  onChange,
}: {
  /** The rule in force; `null` while it is not read (a reader who does not decide). */
  value: ToolAdmission | null;
  /** The integration's definition opens its catalog: the rule does not apply. */
  open: boolean;
  /** Why the reader cannot change it; absent when they can. */
  disabledReason?: string;
  onChange: (value: ToolAdmission) => void;
}) {
  const { t } = useTranslation("agents");
  const idPrefix = useId();
  return (
    <section
      className="flex flex-col gap-3 rounded-lg border p-4"
      aria-labelledby={`${idPrefix}-title`}
      data-testid="tool-admission-rule"
    >
      <div className="flex flex-col gap-1">
        <h3 id={`${idPrefix}-title`} className="text-sm font-medium">
          {t("integrationTools.rule.title")}
        </h3>
        <p className="text-muted-foreground text-sm">{t("integrationTools.rule.description")}</p>
      </div>
      {open ? (
        <Alert variant="info" size="sm" role="note" data-testid="tool-admission-open-catalog">
          <AlertTitle>{t("integrationTools.rule.openCatalog.title")}</AlertTitle>
          <AlertDescription>{t("integrationTools.rule.openCatalog.description")}</AlertDescription>
        </Alert>
      ) : (
        <FieldSet className="@container gap-2" disabled={!!disabledReason || value === null}>
          <FieldLegend variant="label" className="sr-only">
            {t("integrationTools.rule.title")}
          </FieldLegend>
          <RadioGroup
            value={value ?? undefined}
            disabled={!!disabledReason || value === null}
            onValueChange={(next) => onChange(next as ToolAdmission)}
            className="grid-cols-1 gap-3 @2xl:grid-cols-3"
          >
            {CHOICES.map(({ value: choice, icon, recommended }) => (
              <ChoiceTile
                key={choice}
                id={`${idPrefix}-${choice}`}
                value={choice}
                icon={icon}
                data-testid={`tool-admission-${choice}`}
                title={
                  <span className="flex flex-wrap items-center gap-2">
                    {t(CHOICE_KEYS[choice].title)}
                    {recommended && (
                      <Badge variant="secondary" className="font-normal">
                        {t("integrationTools.rule.recommended")}
                      </Badge>
                    )}
                  </span>
                }
                description={t(CHOICE_KEYS[choice].description)}
              />
            ))}
          </RadioGroup>
          {disabledReason && (
            <p className="text-muted-foreground text-xs" data-testid="tool-admission-disabled">
              {disabledReason}
            </p>
          )}
        </FieldSet>
      )}
    </section>
  );
}
