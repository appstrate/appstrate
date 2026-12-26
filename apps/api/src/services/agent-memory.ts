// SPDX-License-Identifier: Apache-2.0

/** The switch of an agent's memory in a space (`space_packages.memory_enabled`). */

import { and, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { spacePackages } from "@appstrate/db/schema";
import { PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import type { DbOrTx } from "../lib/db-helpers.ts";
import type { SpaceScope } from "../lib/scope.ts";

/** The tools of {@link PLATFORM_INTEGRATION_ID} that read or write an agent's memory. */
export const MEMORY_TOOL_NAMES = ["note", "pin", "recall_memory", "edit_note"] as const;
const MEMORY_TOOLS: ReadonlySet<string> = new Set(MEMORY_TOOL_NAMES);

/** Whether the runs of `packageId` in this space read and write its memory; on without a setting. */
export async function isMemoryEnabled(
  { spaceId }: Pick<SpaceScope, "spaceId">,
  packageId: string,
  executor: DbOrTx = db,
): Promise<boolean> {
  const [row] = await executor
    .select({ enabled: spacePackages.memoryEnabled })
    .from(spacePackages)
    .where(and(eq(spacePackages.spaceId, spaceId), eq(spacePackages.packageId, packageId)));
  return row?.enabled ?? true;
}

/** `specs` for a run whose agent's memory is off: not one memory tool, announced or missed. */
export function withoutMemoryTools(specs: readonly IntegrationSpawnSpec[]): IntegrationSpawnSpec[] {
  return specs.map((spec) => {
    if (spec.integrationId !== PLATFORM_INTEGRATION_ID) return spec;
    return spec.toolAllowlist
      ? { ...spec, toolAllowlist: spec.toolAllowlist.filter((name) => !MEMORY_TOOLS.has(name)) }
      : { ...spec, blockedTools: [...(spec.blockedTools ?? []), ...MEMORY_TOOL_NAMES] };
  });
}
