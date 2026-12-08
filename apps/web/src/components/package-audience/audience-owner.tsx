// SPDX-License-Identifier: Apache-2.0

import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { PackageType } from "@appstrate/core/validation";
import type { SpaceListed } from "../space-name";
import { OwnerSpaceName } from "../owner-space-name";
import { homeOwnerKind } from "../../lib/package-owner";
import { isListedSpace } from "../../lib/team-space";
import { isOwnPersonalSpace } from "../../lib/own-personal-space";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { Waiting } from "../loading-skeletons";
import { SkeletonLine } from "../skeleton-line";

/** The home as the reader's listing draws it, or by name alone when the listing lacks it. */
export type OwnerSpace =
  (SpaceListed & { isDefault: boolean; access: "member" | "none" }) | { name: string };

const WHO_EDITS: Record<
  NonNullable<ReturnType<typeof homeOwnerKind>>,
  (t: TFunction, context?: PackageType) => string
> = {
  organization: (t, context) => t("packages.homeOrg", { context }),
  team: (t, context) => t("packages.homeTeam", { context }),
  personal: (t) => t("packages.homePersonal"),
};

/**
 * The top of « Accès »: the owner, read-only, named as the move dialog names it. Who may edit it is
 * said for a package (`type`), its pronoun agreeing with the type.
 */
export function AudienceOwner({
  space,
  type,
  onManageMembers,
}: {
  space: OwnerSpace;
  type?: PackageType;
  /** Stands in the home space; absent when the caller cannot enter it. */
  onManageMembers?: () => void;
}) {
  const { t } = useTranslation("settings");
  const listed = isListedSpace(space) ? space : null;
  const kind = listed && homeOwnerKind(listed);
  // A personal home that is not the reader's own gets no sentence: « yours » would be false.
  const whoEdits =
    type && kind && (kind !== "personal" || isOwnPersonalSpace(listed)) ? WHO_EDITS[kind] : null;
  // A personal space takes no other member (`personal_space_has_no_members`).
  const members = kind && kind !== "personal" ? onManageMembers : undefined;
  return (
    <section className="flex flex-col gap-2" data-testid="audience-owner">
      <h3 className="text-sm font-medium">{t("audience.owner.title")}</h3>
      <div className="flex min-w-0 flex-col gap-1 rounded-lg border px-3 py-2.5">
        {listed ? (
          <OwnerSpaceName space={listed} />
        ) : (
          <span className="truncate text-sm">{space.name}</span>
        )}
        {whoEdits && <p className="text-muted-foreground text-xs">{whoEdits(t, type)}</p>}
        {members && (
          <Link
            to="/workspace-settings/members"
            onClick={members}
            className="self-start text-xs underline"
          >
            {t("packages.homeManageMembers", { context: type })}
          </Link>
        )}
      </div>
    </section>
  );
}

/** {@link AudienceOwner} while the space it names is on its way: its title, then its tile and name. */
export function AudienceOwnerSkeleton() {
  const { t } = useTranslation("settings");
  return (
    <section className="flex flex-col gap-2" data-testid="audience-owner-loading">
      <h3 className="text-sm font-medium">{t("audience.owner.title")}</h3>
      <Waiting className="flex min-w-0 items-center gap-2.5 rounded-lg border px-3 py-2.5">
        <Skeleton className="size-6 shrink-0 rounded-md" />
        <SkeletonLine className="w-40 text-sm" />
      </Waiting>
    </section>
  );
}
