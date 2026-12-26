// SPDX-License-Identifier: Apache-2.0

/**
 * What a message's connection to the platform learns when it opens (the server's instructions and
 * its tools), kept for the next one. Keyed completely: for the chat the server derives both from
 * what the message may do, what each of its spaces grants, and the boot-time catalog, and names no
 * space (enforced by `mcp-surface-key.test.ts`). The TTL evicts a narrower surface a mid-handshake
 * role change stored under the wider key; tool calls are authorized live regardless.
 */

import type { ReachableSpaceGrant } from "@appstrate/core/module";
import type { AppstrateMcpClient } from "@appstrate/mcp-transport";

export interface PlatformMcpSurface {
  instructions?: string;
  tools: Awaited<ReturnType<AppstrateMcpClient["listTools"]>>["tools"];
}

export const MCP_SURFACE_CACHE_MAX_ENTRIES = 64;

/** `permissions` and `spaces` MUST be those of the message's bearer. */
export function platformMcpSurfaceKey(
  url: string,
  permissions: readonly string[],
  spaces: readonly ReachableSpaceGrant[],
): string {
  const parsed = new URL(url);
  const grants = spaces.map((space) =>
    JSON.stringify([[...space.permissions].sort(), space.credentialProxyOpen, space.personal]),
  );
  return JSON.stringify([
    parsed.origin,
    parsed.searchParams.get("renders_cards"),
    [...new Set(permissions)].sort(),
    [...new Set(grants)].sort(),
  ]);
}

export const MCP_SURFACE_CACHE_TTL_MS = 5 * 60_000;

export class McpSurfaceCache {
  readonly #entries = new Map<string, { surface: PlatformMcpSurface; expiresAt: number }>();
  readonly #now: () => number;

  constructor(opts: { now?: () => number } = {}) {
    this.#now = opts.now ?? Date.now;
  }

  get(key: string): PlatformMcpSurface | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    this.#entries.delete(key);
    if (entry.expiresAt <= this.#now()) return undefined;
    this.#entries.set(key, entry);
    return structuredClone(entry.surface);
  }

  set(key: string, surface: PlatformMcpSurface): void {
    this.#entries.delete(key);
    this.#entries.set(key, {
      surface: structuredClone(surface),
      expiresAt: this.#now() + MCP_SURFACE_CACHE_TTL_MS,
    });
    if (this.#entries.size > MCP_SURFACE_CACHE_MAX_ENTRIES) {
      this.#entries.delete(this.#entries.keys().next().value!);
    }
  }

  delete(key: string): void {
    this.#entries.delete(key);
  }
}

export const platformMcpSurfaceCache = new McpSurfaceCache();
