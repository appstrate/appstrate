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
import { loadToolPolicy, resolveEffectiveToolCatalog } from "./integration-tool-catalog.ts";
import { readToolSnapshots } from "./integration-tool-snapshot-reads.ts";
import {
  listUnreadToolReviews,
  readToolReviews,
  upsertToolReviewNotices,
  type ToolReviewScope,
} from "./state/notifications.ts";

/**
 * The people `mayDecideTools` (`lib/package-access.ts`) admits, by its two sources: the home's
 * writers, whose notice is filed in the home, and the holders of `org-integrations:configure`.
 */
async function listToolDeciders(orgId: string, packageId: string) {
  const [[pkg], organization] = await Promise.all([
    db
      .select({ homeSpaceId: packages.homeSpaceId })
      .from(packages)
      .where(and(eq(packages.id, packageId), eq(packages.orgId, orgId)))
      .limit(1),
    listOrgPermissionHolders(orgId, "org-integrations", "configure"),
  ]);
  const homeSpaceId = pkg?.homeSpaceId;
  const writers = homeSpaceId
    ? await listSpacePermissionHolders(homeSpaceId, "integrations", "write")
    : [];
  return { home: homeSpaceId ? { spaceId: homeSpaceId, writers } : null, organization };
}

/** The most tool names a notice carries; its count says how many there are. */
const NOTICE_TOOLS_MAX = 20;

/**
 * Every tool of the integration waiting for the organization's decision, sorted; none once the
 * integration is gone, `null` when its manifest cannot be read. Each stored listing is judged on its
 * own: a tool whose definition changed for one connection waits there, whatever another connection
 * still lists.
 */
async function pendingTools(orgId: string, packageId: string): Promise<string[] | null> {
  const read = await readIntegrationManifestForConnect({ orgId }, packageId);
  if (!read.ok) return read.reason === "not_found" ? [] : null;
  const [snapshots, policy] = await Promise.all([
    readToolSnapshots({ orgId, packageId }),
    loadToolPolicy({ orgId, spaceId: null }, packageId, read.manifest),
  ]);
  const pending = snapshots.flatMap((snapshot) =>
    resolveEffectiveToolCatalog({ integration: read.manifest, policy, snapshots: [snapshot] })
      .filter((entry) => entry.status === "pending")
      .map((entry) => entry.name),
  );
  return [...new Set(pending)].sort();
}

/**
 * Read everyone's `integration_tools_review` notices of `scope` whose integration has no tool left
 * waiting for its organization. Called after every write that can leave none: a decision of the
 * organization, a listing that changed, what the integration declares, the deletion of a connection
 * (its listing goes with it). Without `packageId`, for a deletion whose cascade names no integration;
 * without `orgId`, for a manifest every organization resolves. Never throws: the write it follows is
 * done.
 */
export async function settleToolReviews(scope: ToolReviewScope): Promise<void> {
  try {
    const unread = await listUnreadToolReviews(scope);
    const byIntegration = Map.groupBy(unread, (r) => JSON.stringify([r.orgId, r.packageId]));
    for (const reviews of byIntegration.values()) {
      const { orgId, packageId } = reviews[0]!;
      if ((await pendingTools(orgId, packageId))?.length === 0) await readToolReviews(reviews);
    }
  } catch (err) {
    logger.warn("tool review notices not settled", { ...scope, error: getErrorMessage(err) });
  }
}

/**
 * Ask the people who decide an integration's tools (`integration_tools_review`) to review them,
 * after a snapshot recorded `names` as new or changed and the organization's admission approved what
 * its rule admits. Only when one of `names` is `pending` for the organization: a tool holding an
 * approval listed at no approved definition, or an undeclared one of a closed catalog. The notice
 * lists every pending tool, and one still unread is refreshed. The home's writers are asked in the
 * integration's home space, the other deciders in the organization's default space. Never throws: a
 * snapshot caller must not fail on it.
 */
export async function scheduleToolReviewNotifications(params: {
  orgId: string;
  packageId: string;
  names: readonly string[];
}): Promise<void> {
  try {
    const { orgId, packageId, names } = params;
    const [pending, identity] = await Promise.all([
      pendingTools(orgId, packageId),
      readIntegrationIdentity(orgId, packageId),
    ]);
    if (!pending || !identity) return;
    if (!pending.some((name) => names.includes(name))) return;

    const [deciders, [defaultSpace]] = await Promise.all([
      listToolDeciders(orgId, packageId),
      db
        .select({ id: spaces.id })
        .from(spaces)
        .where(and(eq(spaces.orgId, orgId), eq(spaces.isDefault, true)))
        .limit(1),
    ]);
    const atHome = new Set(deciders.home?.writers);
    const elsewhere = deciders.organization.filter((id) => !atHome.has(id));
    const tools = pending.slice(0, NOTICE_TOOLS_MAX);
    if (atHome.size === 0 && elsewhere.length === 0) {
      logger.info("tool review reaches nobody", { orgId, packageId, pendingTools: tools });
      return;
    }

    const payload: NotificationPayloads["integration_tools_review"] = {
      packageId,
      integration_name: identity.display_name,
      tools,
      tools_count: pending.length,
    };
    if (deciders.home) {
      await upsertToolReviewNotices({
        orgId,
        spaceId: deciders.home.spaceId,
        recipientUserIds: [...atHome],
        payload,
      });
    }
    if (defaultSpace) {
      await upsertToolReviewNotices({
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
