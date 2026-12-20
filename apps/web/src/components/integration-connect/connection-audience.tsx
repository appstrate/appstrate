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
import { NamedTileStack } from "@appstrate/ui/components/named-tile-stack";
import { TileStack } from "@appstrate/ui/components/tile-stack";
import {
  audienceCountText,
  audienceNames,
  type AudienceSummary,
} from "../../lib/connection-audience";

const PERSON_TILE = "size-4 rounded-full";

/** How many names the count's `title` gives before « et N autres ». */
const NAMES_IN_TITLE = 10;

type StackItem = { id: string; name: string | null };

/** The people of a summary, the named ones first, then one anonymous tile per hidden person. */
function stackItems(summary: AudienceSummary): StackItem[] {
  return [
    ...summary.named,
    ...Array.from({ length: summary.total - summary.named.length }, (_, index) => ({
      id: `hidden-${index}`,
      name: null,
    })),
  ];
}

/** One person's face: their tile, or an anonymous one for someone the owner may not see. */
function renderPerson(item: StackItem, className: string) {
  return item.name === null ? (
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
  );
}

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
  return (
    <TileStack
      items={stackItems(summary)}
      keyOf={(item) => item.id}
      tileClass={PERSON_TILE}
      max={max}
      testId={testId}
      render={renderPerson}
    />
  );
}

/**
 * The people a connection reaches, named as every list names several things
 * ({@link NamedTileStack}): their faces, the first named one's name, the others counted « +N »
 * with their names in `title` (it sits in a button: no tooltip of its own). With nobody named,
 * the faces and how many they are; `whenEmpty` for nobody.
 */
export function AudienceName({
  summary,
  whenEmpty,
  testId,
}: {
  summary: AudienceSummary;
  whenEmpty: string;
  testId?: string;
}) {
  const { t, i18n } = useTranslation("settings");
  const lead = summary.named[0];
  const others = lead ? summary.total - 1 : 0;
  return (
    <NamedTileStack
      items={stackItems(summary)}
      keyOf={(item) => item.id}
      render={renderPerson}
      tileClass={PERSON_TILE}
      name={lead?.name ?? audienceCountText(t, summary, whenEmpty)}
      nameTitle={lead?.name}
      others={others}
      othersLabel={
        audienceNames(t, i18n.resolvedLanguage ?? i18n.language, summary, NAMES_IN_TITLE) ?? ""
      }
      interactive={false}
      className="gap-1.5"
      testId={testId}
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
