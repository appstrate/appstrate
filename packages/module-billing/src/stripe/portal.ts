// SPDX-License-Identifier: Apache-2.0

import { getStripe } from "./client.ts";
import { getBillingDb } from "../db.ts";
import { billingAccounts } from "../../drizzle/schema.ts";
import { eq } from "drizzle-orm";

/** `returnUrl` is absolute: where the portal's « return » link leads. */
export async function createPortalSession(orgId: string, returnUrl: string): Promise<string> {
  const db = getBillingDb();
  const [account] = await db
    .select({ stripeCustomerId: billingAccounts.stripeCustomerId })
    .from(billingAccounts)
    .where(eq(billingAccounts.orgId, orgId));

  if (!account?.stripeCustomerId) throw new Error("No Stripe customer for this org");

  const session = await getStripe().billingPortal.sessions.create({
    customer: account.stripeCustomerId,
    return_url: returnUrl,
  });

  return session.url;
}
