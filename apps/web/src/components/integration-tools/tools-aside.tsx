// SPDX-License-Identifier: Apache-2.0

/**
 * The « Outils » tab's aside: the scopes a connection asks for (an OAuth integration only), where
 * the decisions hold, and who takes them.
 */

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@appstrate/ui/components/badge";

function AsideCard({
  title,
  testId,
  children,
}: {
  title: string;
  testId: string;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2 rounded-lg border p-4" data-testid={testId}>
      <h3 className="text-sm font-medium">{title}</h3>
      {children}
    </section>
  );
}

/** The union of the scopes of the tools agents may call, plus each auth's own, per auth. */
export function RequestedScopesCard({
  scopes,
  namesAuth,
  children,
}: {
  scopes: readonly { auth: string; scopes: readonly string[] }[];
  namesAuth: boolean;
  /** What the reader should know of the tools without a declared scope. */
  children?: ReactNode;
}) {
  const { t } = useTranslation("agents");
  return (
    <AsideCard title={t("integrationTools.aside.scopes.title")} testId="tool-requested-scopes">
      {scopes.length === 0 ? (
        <p className="text-muted-foreground text-sm">{t("integrationTools.aside.scopes.none")}</p>
      ) : (
        scopes.map(({ auth, scopes: list }) => (
          <div key={auth} className="flex flex-col gap-1.5">
            {namesAuth && <p className="text-muted-foreground font-mono text-xs">{auth}</p>}
            <div className="flex flex-wrap gap-1.5">
              {list.map((scope) => (
                <Badge key={scope} variant="secondary" className="font-mono font-normal">
                  {scope}
                </Badge>
              ))}
            </div>
          </div>
        ))
      )}
      <p className="text-muted-foreground text-xs">{t("integrationTools.aside.scopes.blocked")}</p>
      {children}
    </AsideCard>
  );
}

export function WhereItAppliesCard({
  activeSpaces,
  everywhere,
}: {
  /** The spaces the reader sees the integration active in. */
  activeSpaces: number;
  /** Active by default in every space. */
  everywhere: boolean;
}) {
  const { t } = useTranslation("agents");
  return (
    <AsideCard title={t("integrationTools.aside.where.title")} testId="tool-where-it-applies">
      <p className="text-muted-foreground text-sm">
        {everywhere
          ? t("integrationTools.aside.where.everywhere")
          : t("integrationTools.aside.where.spaces", { count: activeSpaces })}
      </p>
    </AsideCard>
  );
}

export function WhoDecidesCard() {
  const { t } = useTranslation("agents");
  return (
    <AsideCard title={t("integrationTools.aside.who.title")} testId="tool-who-decides">
      <p className="text-muted-foreground text-sm">{t("integrationTools.aside.who.description")}</p>
    </AsideCard>
  );
}
