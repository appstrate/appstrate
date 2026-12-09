// SPDX-License-Identifier: Apache-2.0

/**
 * The people a connection reaches, drawn: their stacked avatars, and in the share dialog the line
 * that says how many they are and who. Everyone the owner may not see by name stands as an
 * anonymous tile, so the stack counts them too.
 */

import { useTranslation } from "react-i18next";
import { UserRound } from "lucide-react";
import { cn } from "@appstrate/ui/cn";
import { IdentityTile } from "@appstrate/ui/components/identity-tile";
import { TileStack } from "@appstrate/ui/components/tile-stack";
import { audienceNames, type AudienceSummary } from "../../lib/connection-audience";

const PERSON_TILE = "size-4 rounded-full";

type StackItem = { id: string; name: string | null };

/** Up to `max` people (the named ones first), the rest counted as « +N ». */
export function AudienceStack({
  summary,
  max = 3,
  testId,
}: {
  summary: AudienceSummary;
  max?: number;
  testId?: string;
}) {
  if (summary.total === 0) return null;
  const items: StackItem[] = [
    ...summary.named,
    ...Array.from({ length: summary.total - summary.named.length }, (_, index) => ({
      id: `hidden-${index}`,
      name: null,
    })),
  ];
  return (
    <TileStack
      items={items}
      keyOf={(item) => item.id}
      tileClass={PERSON_TILE}
      max={max}
      testId={testId}
      render={(item, className) =>
        item.name === null ? (
          <span
            aria-hidden
            className={cn(
              "bg-muted text-muted-foreground flex shrink-0 items-center justify-center",
              PERSON_TILE,
              className,
            )}
          >
            <UserRound className="size-2.5" />
          </span>
        ) : (
          <IdentityTile
            seed={item.id}
            label={item.name}
            shape="round"
            className={cn(PERSON_TILE, className)}
          />
        )
      }
    />
  );
}

/** The share dialog's foot: who the draft hands the connection to, with their avatars and names. */
export function AudienceLine({ summary, testId }: { summary: AudienceSummary; testId: string }) {
  const { t, i18n } = useTranslation("settings");
  const lead = summary.wholeOrg
    ? t("integration.connection.audience.reachesWholeOrg")
    : summary.total === 0
      ? t("integration.connection.audience.reachesNobody")
      : summary.exact
        ? t("integration.connection.audience.reaches", { count: summary.total })
        : t("integration.connection.audience.reachesUpTo", { count: summary.total });
  const names =
    audienceNames(t, i18n.resolvedLanguage ?? i18n.language, summary) ??
    (summary.total > 0 ? t("integration.connection.audience.namesHidden") : null);
  return (
    <div className="flex items-start gap-2 border-t pt-3" data-testid={testId} aria-live="polite">
      <AudienceStack summary={summary} />
      <div className="grid min-w-0 gap-0.5">
        <p className="text-xs font-medium">{lead}</p>
        {names && <p className="text-muted-foreground text-xs">{names}</p>}
        {summary.open && (
          <p className="text-muted-foreground text-xs">
            {t("integration.connection.audience.reachesOpen")}
          </p>
        )}
      </div>
    </div>
  );
}
