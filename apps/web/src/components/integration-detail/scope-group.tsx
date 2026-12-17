// SPDX-License-Identifier: Apache-2.0

import { FieldLegend } from "@appstrate/ui/components/field";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { TriangleAlert } from "lucide-react";

/** One titled group of the connect dialog's checklists. */
export function ScopeGroup({
  legend,
  children,
  ...props
}: {
  legend: ReactNode;
  children: ReactNode;
  "data-testid"?: string;
}) {
  return (
    <fieldset className="flex min-w-0 flex-col gap-2" {...props}>
      <FieldLegend variant="label">{legend}</FieldLegend>
      {children}
    </fieldset>
  );
}

/** Under a chosen tool or agent: the scopes it needs that were unticked by hand. */
export function MissingScopes({ labels, testId }: { labels: string[]; testId: string }) {
  const { t } = useTranslation("settings");
  return (
    <span
      role="status"
      className="text-warning inline-flex items-center gap-1"
      data-testid={testId}
    >
      <TriangleAlert className="size-3 shrink-0" aria-hidden />
      {t("integration.auth.scopeChoice.missing", { scopes: labels.join(", ") })}
    </span>
  );
}
