// SPDX-License-Identifier: Apache-2.0

/**
 * When the turn of the message at `index` started, as ISO (a string for `useAuiState`): its user
 * message's creation, the message just before it; the message's own without one. The server sends no
 * time: after a reload mid-turn it is the reload's.
 */
export function turnStartOf(
  messages: readonly { readonly role: string; readonly createdAt?: Date }[],
  index: number,
): string | undefined {
  const asked = messages[index - 1];
  return (asked?.role === "user" ? asked : messages[index])?.createdAt?.toISOString();
}
