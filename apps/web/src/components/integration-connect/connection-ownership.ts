// SPDX-License-Identifier: Apache-2.0

import type {
  GovernanceLevel,
  IntegrationConnection,
  MeConnectionEntry,
} from "@appstrate/shared-types";

interface ConnectionOwnerFields {
  owner_type: "user" | "end_user";
  owner_id: string;
}

/** Lists include rows shared by others; only the (type, id) pair identifies the owner. */
export function isConnectionOwnedBy(c: ConnectionOwnerFields, userId: string | undefined): boolean {
  return c.owner_type === "user" && !!userId && c.owner_id === userId;
}

/**
 * `settings` key for why a locked connection refuses unshare/delete; null when unlocked. A lock
 * the organization imposes (`level: organization`) is changed in « Tous les espaces », so
 * `canConfigure` is then the caller's `org-integrations:configure`, else the space's
 * `integrations:configure`.
 */
export function connectionLockHintKey(
  lockedBy: "admin_pin" | "org_default" | null | undefined,
  level: GovernanceLevel | null | undefined,
  canConfigure: boolean,
) {
  if (!lockedBy) return null;
  if (level === "organization") {
    if (lockedBy === "admin_pin") {
      return canConfigure
        ? "integration.connection.lock.orgPin"
        : "integration.connection.lock.orgPinAsk";
    }
    return canConfigure
      ? "integration.connection.lock.orgDefault"
      : "integration.connection.lock.orgDefaultAsk";
  }
  if (lockedBy === "admin_pin") {
    return canConfigure
      ? "integration.connection.lock.adminPin"
      : "integration.connection.lock.adminPinAsk";
  }
  return canConfigure
    ? "integration.connection.lock.spaceDefault"
    : "integration.connection.lock.spaceDefaultAsk";
}

type ReconnectBlock =
  MeConnectionEntry["reconnect_blocked_by"] | IntegrationConnection["reconnect_blocked_by"];

const RECONNECT_BLOCKED_KEY = {
  unidentified_account: "connections.reconnectBlocked.unidentified_account",
  no_space: "connections.reconnectBlocked.no_space",
  this_space: "connections.reconnectBlocked.this_space",
} as const satisfies Record<NonNullable<ReconnectBlock>, string>;

/** `settings` key for why the owner cannot renew a connection where it is listed; null when it can. */
export function reconnectBlockedKey(blockedBy: ReconnectBlock) {
  return blockedBy ? RECONNECT_BLOCKED_KEY[blockedBy] : null;
}
