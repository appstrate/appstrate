// SPDX-License-Identifier: Apache-2.0

/**
 * Which reads move when a resource of the change feed changes (`resource_change`,
 * `packages/db/src/notify.ts`): the server's statement of its own data dependencies, so a client
 * re-reads exactly what a write can have moved, whoever wrote it.
 *
 * A read of ONE resource names it in its path (`/api/me/connections/{connectionId}/audience`) and
 * needs no entry here: the client matches it by the type's path parameter (`RESOURCE_TYPES`).
 * What is listed is every other GET whose answer embeds, counts or is derived from resources of
 * the type. `bun run generate:api` turns this into `apps/web/src/api/resource-reads.ts` and fails
 * on a GET whose response names a field of the type (`connection_id`, `connections`, …) that is
 * listed in neither table: each such read is a decision, never a default.
 */

import type { ResourceType } from "@appstrate/shared-types";

export const RESOURCE_READS: Record<ResourceType, readonly string[]> = {
  connection: [
    "/api/agents/{scope}/{name}/connection-readiness",
    // A schedule's verdict and overrides are judged against its connections.
    "/api/agents/{scope}/{name}/schedules",
    "/api/schedules",
    "/api/schedules/{id}",
    "/api/orgs/{orgId}/schedules",
    "/api/orgs/{orgId}/schedules/{id}",
    // A request's state is derived from its recipients' connections.
    "/api/connection-requests",
    "/api/connection-requests/received",
    "/api/connection-requests/recipients",
    "/api/credential-proxy/connections",
    "/api/credential-proxy/tools",
    "/api/integrations",
    "/api/integrations/connect/context",
    "/api/integrations/{packageId}",
    "/api/integrations/{packageId}/auths/{authKey}/clients",
    "/api/integrations/{packageId}/connections",
    "/api/integrations/{packageId}/default",
    "/api/integrations/{packageId}/pins",
    "/api/me/connections",
    "/api/me/context",
    "/api/me/integration-pins",
    "/api/org-integrations/{scope}/{name}/auths/{authKey}/clients",
    "/api/org-integrations/{scope}/{name}/default",
    "/api/org-integrations/{scope}/{name}/pins/{agentPackageId}",
  ],
  notification: [
    "/api/notifications",
    "/api/notifications/unread-count",
    "/api/orgs/{orgId}/notifications",
    "/api/orgs/{orgId}/notifications/unread-count",
  ],
};

/** GETs whose response names a field of the type without moving with its rows. */
export const RESOURCE_READS_NONE: Record<ResourceType, readonly string[]> = {
  connection: [
    // A run records the connections it used: history, frozen at the run.
    "/api/agents/{scope}/{name}/runs",
    "/api/runs",
    "/api/runs/{id}",
    "/api/orgs/{orgId}/runs",
    "/api/orgs/{orgId}/runs/{id}",
    "/api/schedules/{id}/runs",
    // Call logs: append-only history.
    "/api/integrations/calls",
    "/api/orgs/{orgId}/integrations/calls",
    // A notification quotes a connection id; it moves as a notification.
    "/api/notifications",
    "/api/notifications/{id}",
    "/api/orgs/{orgId}/notifications",
    "/api/orgs/{orgId}/notifications/{id}",
    // Model-provider credentials, another table.
    "/api/model-configs",
    "/api/model-provider-credentials",
    "/api/models",
    // The org's settings: `block_user_connections` and `refuse_broader_connections` are switches, not connections.
    "/api/org-packages/{scope}/{name}/settings",
    // Realtime streams (`connection_update` frames, `x-sse-events`): live events, never cached.
    "/api/realtime/runs",
    "/api/realtime/runs/{id}",
    "/api/realtime/agents/{packageId}/runs",
  ],
  notification: [],
};

/** The response fields that betray a dependency on the type (the generator's check). */
export const RESOURCE_FIELD_PATTERNS: Record<ResourceType, RegExp> = {
  connection: /connection/i,
  notification: /notification/i,
};
