// SPDX-License-Identifier: Apache-2.0

import { markBootstrapTokenConsumed } from "../lib/bootstrap-token.ts";
import { emitEvent } from "../lib/modules/module-loader.ts";
import { provisionDefaultAgentForOrg } from "./default-agent.ts";

/**
 * What follows the commit of a new organization, whichever door created it: `POST /api/orgs`, the
 * sign-up of `AUTH_BOOTSTRAP_OWNER_EMAIL` or the redemption of `AUTH_BOOTSTRAP_TOKEN`. Never
 * throws: a module handler and the agent's provisioning each log their own failure.
 */
export async function organizationCreated(created: {
  orgId: string;
  slug: string;
  defaultSpaceId: string;
  userId: string;
  userEmail: string;
}): Promise<void> {
  // An organization exists, so the token is dead: the SPA stops routing to `/claim`.
  markBootstrapTokenConsumed();
  await emitEvent("onOrgCreate", created.orgId, created.userEmail);
  await provisionDefaultAgentForOrg(
    created.orgId,
    created.slug,
    created.userId,
    created.defaultSpaceId,
  );
}
