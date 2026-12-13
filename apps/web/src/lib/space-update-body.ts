// SPDX-License-Identifier: Apache-2.0

/**
 * The bodies a team space's settings write. `PATCH /api/spaces/{id}`: the space form sends its
 * text fields, only the edited ones; visibility, default role, icon and colour are single choices
 * written on their own. A personal space takes none of them (409 `personal_space_immutable`): its
 * one write is `POST /api/spaces/{id}/convert-to-team`, which names the team it becomes.
 */

import type { AppearanceColor } from "@appstrate/core/appearance";
import type { components, paths } from "../api/client";

type SpaceUpdateBody = NonNullable<
  paths["/api/spaces/{id}"]["patch"]["requestBody"]
>["content"]["application/json"];
type ConvertToTeamBody =
  paths["/api/spaces/{id}/convert-to-team"]["post"]["requestBody"]["content"]["application/json"];
type SpaceObject = components["schemas"]["SpaceObject"];

function cleanDomains(domains: readonly string[]): string[] {
  return domains.map((domain) => domain.trim()).filter(Boolean);
}

export function domainsChanged(stored: readonly string[], next: readonly string[]): boolean {
  const before = cleanDomains(stored);
  const after = cleanDomains(next);
  return before.length !== after.length || after.some((domain, i) => domain !== before[i]);
}

/**
 * Leaving `open` ends the implicit members' access and unshares the
 * connections they shared in the space, which reopening does not restore.
 */
export function visibilityChangeNeedsConfirmation(
  from: SpaceObject["visibility"],
  to: SpaceObject["visibility"],
): boolean {
  return from === "open" && to !== "open";
}

export interface SpaceSettingsDraft {
  name: string;
  domains: string[];
}

/** Compare with the edit baseline, never with a refetch that may contain another admin's changes. */
export function spaceSettingsUpdate(
  baseline: SpaceSettingsDraft,
  next: SpaceSettingsDraft,
): SpaceUpdateBody {
  return {
    ...(next.name !== baseline.name ? { name: next.name.trim() } : {}),
    ...(domainsChanged(baseline.domains, next.domains)
      ? { settings: { allowedRedirectDomains: cleanDomains(next.domains) } }
      : {}),
  };
}

export type SpaceAppearanceChange =
  { field: "icon"; value: string | null } | { field: "color"; value: AppearanceColor | null };

/** The icon or the colour alone; `null` clears it. */
export function spaceAppearanceBody(change: SpaceAppearanceChange): SpaceUpdateBody {
  return change.field === "icon" ? { icon: change.value } : { color: change.value };
}

/** The team a converted personal space becomes, named as typed, without its edge spaces. */
export function convertToTeamBody(name: string): ConvertToTeamBody {
  return { name: name.trim() };
}
