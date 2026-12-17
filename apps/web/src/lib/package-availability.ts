// SPDX-License-Identifier: Apache-2.0

import type { PackageType } from "@appstrate/core/validation";
import type { PackageAvailability } from "@appstrate/shared-types";

type Availability = Pick<PackageAvailability, "via" | "state" | "shared_by">;

/**
 * The sentences, by state then grammatical gender: an integration is feminine in French
 * (« Activée · partagée »), an agent or a skill masculine. Named in full rather than through an
 * i18next context, so every key keeps a literal reference (`locales/test/locale-keys.test.ts`).
 */
const KEYS = {
  on: {
    masculine: {
      home: "packages.availability.home",
      system: "packages.availability.system",
      organization: "packages.availability.organization",
      shared: "packages.availability.shared",
      sharedBy: "packages.availability.sharedBy",
    },
    feminine: {
      home: "packages.availability.home_integration",
      system: "packages.availability.system_integration",
      organization: "packages.availability.organization_integration",
      shared: "packages.availability.shared_integration",
      sharedBy: "packages.availability.sharedBy_integration",
    },
  },
  off: {
    masculine: {
      home: "packages.availability.off.home",
      system: "packages.availability.off.system",
      organization: "packages.availability.off.organization",
      shared: "packages.availability.off.shared",
      sharedBy: "packages.availability.off.sharedBy",
    },
    feminine: {
      home: "packages.availability.off.home_integration",
      system: "packages.availability.off.system_integration",
      organization: "packages.availability.off.organization_integration",
      shared: "packages.availability.off.shared_integration",
      sharedBy: "packages.availability.off.sharedBy_integration",
    },
  },
} as const;

/**
 * The `settings` sentence saying whether the space runs the package and how it got there (the
 * badge of its page and the « Dans cet espace » row of its availability card): « Activé · … » or
 * « Non activé · … » with the provenance, `none` (no row here, and nothing activates it) reading
 * as not activated.
 */
export function availabilityLabel(
  { via, state, shared_by }: Availability,
  type: PackageType,
): {
  key: string;
  params: { name?: string };
} {
  const keys =
    KEYS[state === "active" ? "on" : "off"][type === "integration" ? "feminine" : "masculine"];
  if (via !== "shared") return { key: keys[via], params: {} };
  return shared_by
    ? { key: keys.sharedBy, params: { name: shared_by.name } }
    : { key: keys.shared, params: {} };
}

/** Why the package does not run in the working space: switched off there, or not placed there. */
export type OffHere = "inactive" | "unplaced" | null;

/**
 * What a skill's page says of the working space: only that it is not placed there. Switched off
 * there, its availability card says it and its menu switches it on.
 */
export function skillOffHere(detail: { availability?: PackageAvailability | null }): OffHere {
  return detail.availability === null ? "unplaced" : null;
}

/** A detail's answer for the space it was read from (`availability` is `null` where not placed). */
export function offHere(detail: {
  active: boolean;
  availability?: PackageAvailability | null;
}): OffHere {
  if (detail.availability === null) return "unplaced";
  return detail.active ? null : "inactive";
}
