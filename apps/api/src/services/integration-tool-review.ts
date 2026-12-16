// SPDX-License-Identifier: Apache-2.0

import { and, eq } from "drizzle-orm";
import { getErrorMessage } from "@appstrate/core/errors";
import { db } from "@appstrate/db/client";
import { packages, spaces, type NotificationPayloads } from "@appstrate/db/schema";
import { logger } from "../lib/logger.ts";
import { listOrgPermissionHolders, listSpacePermissionHolders } from "../lib/space-role.ts";
import {
  readIntegrationIdentity,
  readIntegrationManifestForConnect,
} from "./integration-service.ts";
import {
  loadOrganizationToolPolicy,
  resolveEffectiveToolCatalog,
} from "./integration-tool-catalog.ts";
import { readToolSnapshots } from "./integration-tool-snapshot-reads.ts";
import { insertUserNotifications } from "./state/notifications.ts";

/**
 * Who decides an integration's tools for the organization: the holders of
 * `org-integrations:configure`, and whoever may write the integration in its home space (who can
 * already make a tool available by declaring it). Each with the space their notice is filed in: the
 * home for its writers, the organization's default space for the others.
 */
async function listToolDeciders(
  orgId: string,
  packageId: string,
): Promise<{ homeSpaceId: string | null; homeWriters: string[]; organization: string[] }> {
  const [[pkg], organization] = await Promise.all([
    db
      .select({ homeSpaceId: packages.homeSpaceId })
      .from(packages)
      .where(and(eq(packages.id, packageId), eq(packages.orgId, orgId)))
      .limit(1),
    listOrgPermissionHolders(orgId, "org-integrations", "configure"),
  ]);
  const homeSpaceId = pkg?.homeSpaceId ?? null;
  const homeWriters =
    homeSpaceId === null
      ? []
      : await listSpacePermissionHolders(homeSpaceId, "integrations", "write");
  return { homeSpaceId, homeWriters, organization };
}

/**
 * Ask the people who decide an integration's tools (`integration_tools_review`) to review the
 * tools its server just offered or changed, after a snapshot recorded `names` as new or changed and
 * the organization's admission approved what its rule admits. Only when one of `names` is `pending`
 * for the organization: a tool holding an approval listed at no approved definition, or an
 * undeclared tool of a closed catalog not approved at its current one (an open catalog without a
 * pin asks nobody). One notice per decider ({@link listToolDeciders}); one unread notice per
 * (recipient, integration): the partial unique index absorbs the rest. Never throws: a snapshot
 * caller must not fail on it.
 */
export async function scheduleToolReviewNotifications(params: {
  orgId: string;
  packageId: string;
  connectionId: string | null;
  names: readonly string[];
}): Promise<void> {
  try {
    const { orgId, packageId, connectionId, names } = params;
    const [read, identity] = await Promise.all([
      readIntegrationManifestForConnect({ orgId }, packageId),
      readIntegrationIdentity(orgId, packageId),
    ]);
    if (!read.ok || !identity) return;

    const [snapshots, policy] = await Promise.all([
      readToolSnapshots({ orgId, packageId, connectionIds: [connectionId] }),
      loadOrganizationToolPolicy(orgId, packageId, read.manifest),
    ]);
    const pending = resolveEffectiveToolCatalog({ integration: read.manifest, policy, snapshots })
      .filter((entry) => entry.status === "pending" && names.includes(entry.name))
      .map((entry) => entry.name);
    if (pending.length === 0) return;

    const [deciders, [defaultSpace]] = await Promise.all([
      listToolDeciders(orgId, packageId),
      db
        .select({ id: spaces.id })
        .from(spaces)
        .where(and(eq(spaces.orgId, orgId), eq(spaces.isDefault, true)))
        .limit(1),
    ]);
    const atHome = new Set(deciders.homeSpaceId === null ? [] : deciders.homeWriters);
    const elsewhere = deciders.organization.filter((id) => !atHome.has(id));
    if (atHome.size === 0 && elsewhere.length === 0) {
      logger.info("tool review reaches nobody", {
        orgId,
        packageId,
        connectionId,
        pendingTools: pending.slice(0, 20),
      });
      return;
    }

    const payload: NotificationPayloads["integration_tools_review"] = {
      packageId,
      integration_name: identity.display_name,
    };
    if (deciders.homeSpaceId !== null && atHome.size > 0) {
      await insertUserNotifications("integration_tools_review", {
        orgId,
        spaceId: deciders.homeSpaceId,
        recipientUserIds: [...atHome],
        payload,
      });
    }
    if (defaultSpace && elsewhere.length > 0) {
      await insertUserNotifications("integration_tools_review", {
        orgId,
        spaceId: defaultSpace.id,
        recipientUserIds: elsewhere,
        payload,
      });
    }
  } catch (err) {
    logger.warn("tool review notifications not scheduled", {
      packageId: params.packageId,
      error: getErrorMessage(err),
    });
  }
}
