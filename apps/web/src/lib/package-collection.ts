// SPDX-License-Identifier: Apache-2.0

import type { PackageType } from "@appstrate/core/validation";
import type { CardItem } from "./package-card-item";
import { matchesSearch } from "./strings";

export const PACKAGE_ORIGINS = ["local", "system"] as const;
export const PACKAGE_ACTIVITIES = ["active", "inactive"] as const;
export const AGENT_INTERACTIONS = ["conversation", "other"] as const;

/** The rows the bar's search and filters leave; an empty selection keeps all. */
export function narrowPackages(
  items: CardItem[],
  {
    query,
    origins,
    activities,
    interactions = [],
    holds,
  }: {
    query: string;
    origins: readonly (typeof PACKAGE_ORIGINS)[number][];
    /** Absent where the list cannot say what is running or used. */
    activities?: readonly (typeof PACKAGE_ACTIVITIES)[number][];
    interactions?: readonly (typeof AGENT_INTERACTIONS)[number][];
    holds: PackageType;
  },
): CardItem[] {
  return items.filter((item) => {
    // Name, description and keywords — everything a card puts on screen.
    if (!matchesSearch(query, [item.displayName, item.description, item.keywords])) return false;
    if (origins.length > 0 && !origins.includes(item.source ?? "local")) return false;
    const interaction = item.conversation ? "conversation" : "other";
    if (interactions.length > 0 && !interactions.includes(interaction)) return false;
    if (!activities || activities.length !== 1) return true;
    const isActive = holds === "agent" ? Boolean(item.runningRuns) : Boolean(item.usedByAgents);
    return activities[0] === "active" ? isActive : !isActive;
  });
}
