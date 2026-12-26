// SPDX-License-Identifier: Apache-2.0

import type { SubscriptionModelRequests } from "@appstrate/core/chat-contract";

/** A subscription's requests over a token that never changes, on the global `fetch`. */
export function subscriptionRequests(
  token: string,
  overrides: Partial<SubscriptionModelRequests> = {},
): SubscriptionModelRequests {
  return {
    fetch: globalThis.fetch,
    auth: {
      current: async () => token,
      renewed: async () => token,
      isDead: () => false,
    },
    bounds: { firstResponseMs: 10_000, idleMs: 10_000 },
    ...overrides,
  };
}
