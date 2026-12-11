// SPDX-License-Identifier: Apache-2.0

import type { operations } from "../api/schema";
import { linkedSpacePath } from "./across-spaces";
import { scheduleRest, studioPath, type StudioScope } from "./addresses";
import { scheduleSettingsHref, type ScheduleSettingsSection } from "./schedule-options";

export type DepartureImpactItem =
  operations["getMemberDepartureImpact"]["responses"][200]["content"]["application/json"]["data"][number];

/**
 * The schedule settings section that fixes an item. A schedule that runs as the leaving member
 * changes ACTOR first, always: the connections section only lets the viewer pick their own
 * connections and resets stale picks after an actor change, so any replacement connection comes
 * as the second step. A schedule of another actor on a connection the member shared only needs
 * another connection.
 */
export function departureFixSection(
  item: Pick<DepartureImpactItem, "cause">,
): Extract<ScheduleSettingsSection, "identity" | "connections"> {
  return item.cause === "actor_left_org" ? "identity" : "connections";
}

/**
 * Where the admin fixes an item: its schedule's settings, opened in the schedule's own space.
 * `scope` is the page's (the organization's slug, the space it stands in).
 */
export function departureFixHref(
  item: Pick<DepartureImpactItem, "id" | "cause" | "lost_integrations" | "space">,
  scope: StudioScope,
): string {
  return linkedSpacePath(
    scheduleSettingsHref(studioPath(scope, scheduleRest(item.id)), departureFixSection(item)),
    item.space.id,
  );
}
