// SPDX-License-Identifier: Apache-2.0

import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { PricingStatus } from "./pricing-status.ts";

/**
 * The status of a sum over the aggregated rows, the WORST of theirs: any `unpriced` makes it
 * unpriced, else any `partial` partial, since one such row is enough to make the total an
 * undercount. NULL when no row carries one, never coerced to `priced`.
 */
export function worstPricingStatus(status: SQLWrapper): SQL<PricingStatus | null> {
  return sql<PricingStatus | null>`CASE
    WHEN bool_or(${status} = 'unpriced') THEN 'unpriced'
    WHEN bool_or(${status} = 'partial') THEN 'partial'
    WHEN count(${status}) > 0 THEN 'priced'
  END`;
}
