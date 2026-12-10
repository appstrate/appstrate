// SPDX-License-Identifier: Apache-2.0

// The owner block of « Accès »: the space that owns the package, picked among those the reader may
// move it to, and, once another is picked, « Laisser en place » in the space it leaves and what the
// move does there (its schedules, an integration's OAuth clients, who publishes next). Written first
// on « Enregistrer » (`PUT …/home`).

import { useTranslation } from "react-i18next";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import type { PackageType } from "@appstrate/core/validation";
import { OptionSelect } from "@/components/app-ui/option-select";
import { CheckboxField } from "@/components/app-ui/checkbox-field";
import { FormItem } from "@/components/app-ui/form-item";
import { OwnerSpaceName } from "../owner-space-name";
import { Waiting } from "../loading-skeletons";
import { SkeletonLine } from "../skeleton-line";
import { spaceLabel } from "../../lib/space-label";
import { packageOwnerName } from "../../lib/package-owner";
import { previousHomeSchedules } from "../../lib/package-home";
import { useSchedules } from "../../hooks/use-schedules";
import { useRowSpaceGrants } from "../../hooks/use-permissions";
import type { HomeListed } from "./audience-reach";

/** What the move does to the schedules of the space being left; follows « Laisser en place » live. */
export function PreviousHomeSchedules({
  state,
  keep,
  space,
}: {
  state: ReturnType<typeof previousHomeSchedules> | null;
  keep: boolean;
  space: string;
}) {
  const { t } = useTranslation("settings");
  if (state === null) return null;
  let text: string;
  if (state === "unknown") {
    text = keep
      ? t("packages.moveHomeSchedulesKeptUnknown", { space })
      : t("packages.moveHomeSchedulesDisabledUnknown", { space });
  } else if (state === 0) {
    text = t("packages.moveHomeSchedulesNone", { space });
  } else {
    text = keep
      ? t("packages.moveHomeSchedulesKept", { count: state, space })
      : t("packages.moveHomeSchedulesDisabled", { count: state, space });
  }
  return (
    <p className="text-muted-foreground text-xs tabular-nums" data-testid="move-home-schedules">
      {text}
    </p>
  );
}

/**
 * What the move does to an integration's OAuth clients, which serve its owner; follows « Laisser en
 * place » live. Kept in place, a team space stays one they serve; otherwise they leave it unless one
 * of their access options covers it.
 */
export function ClientsFollowOwner({
  type,
  keep,
  team,
  space,
}: {
  type: PackageType;
  keep: boolean;
  /** The space being left is a team space (not a personal one). */
  team: boolean;
  space: string;
}) {
  const { t } = useTranslation("settings");
  if (type !== "integration") return null;
  return (
    <p className="text-muted-foreground text-xs" data-testid="move-home-clients-follow">
      {keep && team
        ? t("packages.moveHomeClientsKept", { space })
        : t("packages.moveHomeClientsFollow", { space })}
    </p>
  );
}

export function AudienceOwner({
  packageId,
  type,
  home,
  destinations,
  movable,
  owner,
  keep,
  keptByOffer = false,
  disabled,
  onOwnerChange,
  onKeepChange,
}: {
  packageId: string;
  type: PackageType;
  /** The space that owns it now, as the listing draws it. */
  home: HomeListed | undefined;
  /** The spaces the reader may move it to (`writableDestinations`). */
  destinations: readonly HomeListed[];
  /** The reader may move it (`mayMoveHome`). */
  movable: boolean;
  /** The owner picked; the current one until another is. */
  owner: string | undefined;
  keep: boolean;
  /** The organization's offer keeps it in the team home it leaves: « Laisser en place » is moot. */
  keptByOffer?: boolean;
  disabled?: boolean;
  onOwnerChange: (spaceId: string) => void;
  onKeepChange: (keep: boolean) => void;
}) {
  const { t } = useTranslation("settings");
  const moving = !!owner && owner !== home?.id;
  // Only agents have schedules; counting them needs `schedules:read` in the space being left.
  const grants = useRowSpaceGrants();
  const readable = grants(home?.id, "schedules:read");
  const countable = type === "agent" && moving && !!home;
  const schedules = useSchedules(countable && readable ? packageId : undefined, {
    spanning: true,
  });
  const schedulesState =
    countable && home
      ? previousHomeSchedules(schedules.data, home.id, { readable, isError: schedules.isError })
      : null;
  const options = [...(home ? [home] : []), ...destinations].map((space) => ({
    value: space.id,
    label: <OwnerSpaceName space={space} />,
    textValue: packageOwnerName(space, t),
  }));
  const left = home && spaceLabel(home, t);
  return (
    <div className="flex flex-col gap-2" data-testid="audience-owner">
      <FormItem
        id="audience-owner-select"
        label={t("audience.owner")}
        hint={
          moving
            ? t("packages.moveHomePublisher")
            : movable && destinations.length === 0
              ? t("packages.moveHomeEmpty")
              : undefined
        }
      >
        <OptionSelect
          id="audience-owner-select"
          value={owner ?? home?.id}
          onValueChange={onOwnerChange}
          disabled={disabled || !movable || destinations.length === 0}
          className="h-9 w-full"
          aria-label={t("audience.owner")}
          options={options}
        />
      </FormItem>
      {moving && home && left && (
        <div className="bg-muted/40 flex flex-col gap-2 rounded-lg border p-3">
          {/* Only a team space keeps its row once it no longer owns the package. */}
          {keptByOffer ? (
            <p className="text-sm" data-testid="move-home-kept-by-offer">
              {t("audience.ownerKeptByOffer", { space: left })}
            </p>
          ) : (
            !home.personal && (
              <CheckboxField
                id="audience-owner-keep"
                label={t("packages.moveHomeKeep", { space: left })}
                description={
                  keep
                    ? t("packages.moveHomeKeepHint", { space: left })
                    : t("packages.moveHomeReleaseHint", { space: left })
                }
                checked={keep}
                disabled={disabled}
                onCheckedChange={(checked) => onKeepChange(checked === true)}
                data-testid="move-home-keep"
              />
            )
          )}
          <PreviousHomeSchedules
            state={schedulesState}
            keep={(keep || keptByOffer) && !home.personal}
            space={left}
          />
          <ClientsFollowOwner
            type={type}
            keep={keep || keptByOffer}
            team={!home.personal}
            space={left}
          />
        </div>
      )}
    </div>
  );
}

/** « Accès » while the library loads: the owner select, the mode select and the list of spaces. */
export function AudienceSkeleton() {
  const field = <Skeleton className="h-9 w-full rounded-md" />;
  return (
    <Waiting className="flex flex-col gap-5">
      <div className="flex flex-col gap-2">
        <SkeletonLine className="w-24 text-sm" />
        {field}
      </div>
      <div className="flex flex-col gap-1.5">
        {field}
        <SkeletonLine className="w-64 text-xs" />
      </div>
      <div className="divide-border divide-y rounded-lg border">
        {Array.from({ length: 4 }, (_, index) => (
          <div key={index} className="flex items-center justify-between gap-2 px-3 py-2.5">
            <span className="flex items-center gap-2">
              <Skeleton className="size-4 rounded-sm" />
              <Skeleton className="size-6 rounded-lg" />
              <SkeletonLine className="w-32 text-sm" />
            </span>
            <Skeleton className="h-6 w-11 rounded-full" />
          </div>
        ))}
      </div>
    </Waiting>
  );
}
