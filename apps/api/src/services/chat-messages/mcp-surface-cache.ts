// SPDX-License-Identifier: Apache-2.0

/**
 * What a message's connection to the platform learns when it opens (the server's instructions and
 * its tools), kept for the next one. Keyed completely: for the chat the server derives both from
 * what the message may do, what each of its spaces grants, and the boot-time catalog, and names no
 * space (enforced by `mcp-surface-key.test.ts`). The TTL evicts a narrower surface a mid-handshake
 * role change stored under the wider key; tool calls are authorized live regardless.
 */

import { createHash } from "node:crypto";
import { createCache } from "@appstrate/core/cache";
import type { ReachableSpaceGrant } from "@appstrate/core/module";
import type { AppstrateMcpClient } from "@appstrate/mcp-transport";

export interface PlatformMcpSurface {
  instructions?: string;
  tools: Awaited<ReturnType<AppstrateMcpClient["listTools"]>>["tools"];
}

/**
 * `permissions` and `spaces` MUST be those of the message's bearer. Hashed: an invalidation carries
 * the key in a `NOTIFY`, which refuses more than 8,000 bytes.
 */
export function platformMcpSurfaceKey(
  url: string,
  permissions: readonly string[],
  spaces: readonly ReachableSpaceGrant[],
): string {
  const parsed = new URL(url);
  const grants = spaces.map((space) =>
    JSON.stringify([[...space.permissions].sort(), space.credentialProxyOpen, space.personal]),
  );
  const surface = JSON.stringify([
    parsed.origin,
    parsed.searchParams.get("renders_cards"),
    [...new Set(permissions)].sort(),
    [...new Set(grants)].sort(),
  ]);
  return createHash("sha256").update(surface).digest("hex");
}
export const platformMcpSurfaceCache = createCache<PlatformMcpSurface>({
  name: "platform-mcp-surface",
  ttlMs: 5 * 60_000,
  max: 64,
});
