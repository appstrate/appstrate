// SPDX-License-Identifier: Apache-2.0

// The owner block of « Accès »: the space that owns the package, picked among those the reader may
// move it to, with who edits it there and the link to its members; once another is picked, what the
// move does in the space it leaves (its schedules, an integration's OAuth clients, who publishes
// next). Whether that space keeps the package is its
// row's tick in the list below. Written first on « Enregistrer » (`PUT …/home`).

import { Link } from "react-router-dom";
import { useStudioPath } from "../../hooks/use-scope";
import { isSpaceId } from "../../lib/addresses";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import type { PackageType } from "@appstrate/core/validation";
import { OptionSelect } from "@/components/app-ui/option-select";
import { FormItem } from "@/components/app-ui/form-item";
import { OwnerSpaceName } from "../owner-space-name";
import { Waiting } from "../loading-skeletons";
import { SkeletonLine } from "../skeleton-line";
import { spaceLabel } from "../../lib/space-label";
import { homeOwnerKind, packageOwnerName } from "../../lib/package-owner";
import { isOwnPersonalSpace } from "../../lib/own-personal-space";
import { previousHomeSchedules } from "../../lib/package-home";
import { useSchedules } from "../../hooks/use-schedules";
import { useRowSpaceGrants } from "../../hooks/use-permissions";
import type { HomeListed } from "./audience-reach";

const WHO_EDITS: Record<
  ReturnType<typeof homeOwnerKind>,
  (t: TFunction, type: PackageType) => string
> = {
  organization: (t, context) => t("packages.homeOrg", { context }),
  team: (t, context) => t("packages.homeTeam", { context }),
  personal: (t) => t("packages.homePersonal"),
};

/** What the move does to the schedules of the space being left; follows its row's tick live. */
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
 * What the move does to an integration's OAuth clients, which serve its owner; follows the left
 * space's tick live. Kept in place, a team space stays one they serve; otherwise they leave it unless one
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
  disabled,
  onManageMembers,
  onOwnerChange,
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
  /** The space it leaves keeps it once saved: its row in the list stays ticked. */
  keep: boolean;
  disabled?: boolean;
  /** Stands in the owner space; absent when the reader cannot enter it. */
  onManageMembers?: () => void;
  onOwnerChange: (spaceId: string) => void;
}) {
  const { t } = useTranslation("settings");
  const studio = useStudioPath();
  const membersHref = studio("settings/members", home && isSpaceId(home.id) ? home.id : undefined);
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
  const kind = home && homeOwnerKind(home);
  // A personal home that is not the reader's own gets no sentence: « yours » would be false.
  const whoEdits =
    kind && (kind !== "personal" || isOwnPersonalSpace(home)) ? WHO_EDITS[kind](t, type) : null;
  // A personal space takes no other member (`personal_space_has_no_members`).
  const members = kind !== "personal" && onManageMembers && (
    <Link to={membersHref} onClick={onManageMembers} className="underline">
      {t("packages.homeManageMembers", { context: type })}
    </Link>
  );
  return (
    <div className="flex flex-col gap-2" data-testid="audience-owner">
      <FormItem
        id="audience-owner-select"
        label={t("audience.owner")}
        hint={
          moving ? (
            t("packages.moveHomePublisher")
          ) : (
            <>
              {whoEdits ?? (!movable && t("audience.ownerLocked"))} {members}
              {movable && destinations.length === 0 && (
                <span className="block">{t("packages.moveHomeEmpty")}</span>
              )}
            </>
          )
        }
      >
        <OptionSelect
          value={owner ?? home?.id}
          onValueChange={onOwnerChange}
          disabled={disabled || !movable || destinations.length === 0}
          className="h-9 w-full"
          options={options}
        />
      </FormItem>
      {moving && home && left && (
        <div className="flex flex-col gap-1" data-testid="move-home-consequences">
          <PreviousHomeSchedules state={schedulesState} keep={keep} space={left} />
          <ClientsFollowOwner type={type} keep={keep} team={!home.personal} space={left} />
        </div>
      )}
    </div>
  );
}

/**
 * « Accès » while the library loads: the owner select and who edits it, the mode select under its
 * label and the list of spaces under its column header.
 */
export function AudienceSkeleton() {
  const field = <Skeleton className="h-9 w-full rounded-md" />;
  return (
    <Waiting className="flex flex-col gap-5">
      <div className="flex flex-col gap-2">
        <SkeletonLine className="w-24 text-sm" />
        {field}
        <SkeletonLine className="w-72 text-sm" />
      </div>
      <div className="flex flex-col gap-1.5">
        <SkeletonLine className="mb-0.5 w-28 text-sm" />
        {field}
        <SkeletonLine className="w-64 text-xs" />
      </div>
      <div className="divide-border divide-y overflow-hidden rounded-lg border">
        <div className="bg-muted/40 flex justify-between gap-3 px-3 py-1.5">
          <SkeletonLine className="w-12 text-xs" />
          <SkeletonLine className="w-12 text-xs" />
        </div>
        {Array.from({ length: 4 }, (_, index) => (
          <div key={index} className="flex min-h-11 items-center justify-between gap-3 px-3 py-2">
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
