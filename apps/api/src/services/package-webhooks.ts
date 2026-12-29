// SPDX-License-Identifier: Apache-2.0

import { and, eq, inArray } from "drizzle-orm";
import { webhooks } from "@appstrate/db/schema";
import type { DbOrTx } from "../lib/db-helpers.ts";

/** Switch off the webhooks limited to packages being deleted: they have nothing left to report. */
export async function switchOffPackageWebhooks(
  executor: DbOrTx,
  orgId: string,
  packageIds: string[],
): Promise<void> {
  await executor
    .update(webhooks)
    .set({ enabled: false, updatedAt: new Date() })
    .where(and(eq(webhooks.orgId, orgId), inArray(webhooks.packageId, packageIds)));
}
