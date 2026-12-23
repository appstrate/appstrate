// SPDX-License-Identifier: Apache-2.0

import type { NotificationItem } from "./notification-row";

/** The kinds of notification the history filters on, and the wire types each one stands for. */
const NOTIFICATION_GROUPS = {
  runs: ["run_failed"],
  messages: ["agent_message"],
  connections: [
    "credential_needs_reconnection",
    "connection_scopes_requested",
    "connection_requested",
  ],
  tools: ["integration_tools_review"],
} as const satisfies Record<string, readonly NotificationItem["type"][]>;

export type NotificationGroup = keyof typeof NOTIFICATION_GROUPS;

export const NOTIFICATION_GROUP_KEYS = Object.keys(NOTIFICATION_GROUPS) as NotificationGroup[];

/** The types to ask for; `undefined`, every one, when no group is picked. */
export function typesOf(
  groups: readonly NotificationGroup[],
): NotificationItem["type"][] | undefined {
  return groups.length > 0 ? groups.flatMap((group) => [...NOTIFICATION_GROUPS[group]]) : undefined;
}
