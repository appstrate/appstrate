// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { lowestPresetGranting } from "../lib/lowest-preset";
import {
  blamesRole,
  needPermissions,
  roleRefusalText,
  roleRefusesIn,
  type RoleRefusalFacts,
  type SpaceNeed,
} from "../lib/role-refusal";
import { spaceLabel } from "../lib/space-label";
import { useAppConfig } from "./use-app-config";
import { useCurrentSpaceId } from "./use-current-space";
import { useOrg } from "./use-org";
import { useOverviewMode } from "./use-overview-mode";
import type { usePageSpace } from "./use-page-space";
import { catalogRoleLabel, spaceRoleLabel, useRoles } from "./use-roles";
import { useSpaces } from "./use-spaces";

/**
 * What a refusal of `needs` (any of them) in `spaceId` names (`roleRefusalText`): the reader's role
 * there, the lowest preset holding one of `needs`, whether the space is their personal one, and
 * the space itself when it is not the working one or « Tous les espaces » is on. `resolved` and
 * `held` say whether the role may be blamed at all (`blamesRole`): unknown while the spaces load,
 * for a space they hold no role in, or when the role holds one of `needs` (another cause refuses).
 * The catalogue is read only where the org role holds `roles:read` (a guest would be refused it),
 * only while `enabled`, and only when the role holds none of `needs`.
 */
export function useRoleRefusal(
  spaceId: string | null | undefined,
  needs: readonly string[],
  enabled = true,
): RoleRefusalFacts {
  const { t } = useTranslation();
  const { currentOrg } = useOrg();
  const { data: spaces } = useSpaces();
  const workingSpaceId = useCurrentSpaceId();
  const { on: overview } = useOverviewMode();
  const space = spaceId ? spaces?.find((row) => row.id === spaceId) : undefined;
  const resolved = !!space && space.role !== null;
  const held = !!space && needs.some((permission) => space.permissions.includes(permission));
  const asksPreset =
    (currentOrg?.permissions.includes("roles:read") ?? false) &&
    resolved &&
    needs.length > 0 &&
    !held;
  // A disabled query still answers from the cache: the catalogue counts only where it is asked.
  const { data: catalogue } = useRoles(enabled && asksPreset);
  const preset = asksPreset ? lowestPresetGranting(needs, catalogue) : null;
  return {
    role: spaceRoleLabel(space?.role, t) ?? t("settings:spaceMembers.noRole"),
    needed: preset && catalogRoleLabel(preset, t),
    personal: space?.personal ?? false,
    space: space ? spaceLabel(space, t) : null,
    elsewhere: overview || spaceId !== workingSpaceId,
    resolved,
    held,
  };
}

/**
 * Why a deed is greyed in « Tous les espaces » (`greyed`): its role refusal in the page's space
 * when the object is there (`among`) and only the role refuses `need`; any other cause keeps
 * « Indisponible dans … ». Undefined while not greyed.
 */
export function usePageSpaceReason(
  page: ReturnType<typeof usePageSpace>,
  greyed: boolean,
  need: SpaceNeed | undefined,
  among?: readonly string[],
): string | undefined {
  const { t } = useTranslation();
  const { features } = useAppConfig();
  const space = greyed ? page.space : undefined;
  const byRole = !!space && !!need && roleRefusesIn(space, need, among, features);
  const facts = useRoleRefusal(space?.id, need ? needPermissions(need) : [], byRole);
  if (!greyed) return undefined;
  return byRole && blamesRole(facts)
    ? roleRefusalText(t, "common:pageSpace.roleRefused", facts)
    : page.unavailable;
}

/**
 * Whether the reader's role in a package's home refuses `permission`: the home is one of their
 * spaces and their role there lacks it. False for a home out of their reach (a system package, a
 * colleague's personal space, a space they are not a member of), where no role of theirs refuses.
 */
export function useHomeRoleRefuses(
  homeSpaceId: string | null | undefined,
  permission: string,
): boolean {
  const { data: spaces } = useSpaces();
  const home = homeSpaceId
    ? spaces?.find((space) => space.id === homeSpaceId && space.role !== null)
    : undefined;
  return !!home && !home.permissions.includes(permission);
}
