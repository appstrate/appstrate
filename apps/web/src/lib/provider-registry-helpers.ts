// SPDX-License-Identifier: Apache-2.0

// Registry-driven lookups over `ProviderRegistryEntry[]`; no provider constant lives in the client.

import type { ProviderRegistryEntry } from "../hooks/use-model-provider-credentials";

/** Picker value of the one "custom endpoint" row every `baseUrlOverridable` entry collapses into; picker-only. */
export const CUSTOM_ENDPOINT_ID = "__custom_endpoint__";

/** How a service is connected: its own entry's mode and those of every entry that joins it. */
export type ConnectModes = readonly ("api_key" | "oauth2")[];

type ProviderPickerRow<T> =
  | { kind: "provider"; featured: boolean; entry: T; modes: ConnectModes }
  | { kind: "customEndpoint"; featured: false };

/**
 * One row per SERVICE, a configuration's provider (`config_provider_id` is its own id): an entry
 * that only connects another provider's family (`claude-code` → `anthropic`) is a mode of that
 * row, never a row of its own, since both make the same configuration. Pinned-endpoint services,
 * then one custom-endpoint row (in the "other" group) if any qualifies.
 */
export function buildProviderPickerRows<
  T extends {
    providerId: string;
    config_provider_id: string;
    authMode: "api_key" | "oauth2";
    featured: boolean;
    baseUrlOverridable: boolean;
  },
>(entries: readonly T[]): ProviderPickerRow<T>[] {
  const rows: ProviderPickerRow<T>[] = entries
    .filter((e) => !e.baseUrlOverridable && e.config_provider_id === e.providerId)
    .map((entry) => {
      const family = entries.filter((e) => e.config_provider_id === entry.providerId);
      const modes = (["api_key", "oauth2"] as const).filter((mode) =>
        family.some((e) => e.authMode === mode),
      );
      return { kind: "provider", featured: family.some((e) => e.featured), entry, modes };
    });
  if (entries.some((e) => e.baseUrlOverridable)) {
    rows.push({ kind: "customEndpoint", featured: false });
  }
  return rows;
}

export function pickedProviderId<T extends { providerId: string; baseUrlOverridable: boolean }>(
  picked: string,
  entries: readonly T[],
): string {
  if (picked !== CUSTOM_ENDPOINT_ID) return picked;
  return entries.find((e) => e.baseUrlOverridable)?.providerId ?? "";
}

/** Match on `apiShape` and `baseUrl` prefix; trailing slashes are ignored. */
function findProviderByApiShapeAndBaseUrl(
  apiShape: string | null,
  baseUrl: string | null | undefined,
  registry: readonly ProviderRegistryEntry[],
): ProviderRegistryEntry | undefined {
  if (!apiShape || !baseUrl) return undefined;
  const normalized = baseUrl.replace(/\/+$/, "");
  return registry.find(
    (p) => p.apiShape === apiShape && normalized.startsWith(p.defaultBaseUrl.replace(/\/+$/, "")),
  );
}

export function getProviderById(
  id: string,
  registry: readonly ProviderRegistryEntry[],
): ProviderRegistryEntry | undefined {
  return registry.find((p) => p.providerId === id);
}

/** The registry entry behind a saved row: `providerId` first, else the `(apiShape, base_url)` match for rows with a hidden binding (built-in credentials, aliased models). */
export function resolveProviderEntry(
  row: { providerId?: string | null; apiShape: string | null; base_url: string | null },
  registry: readonly ProviderRegistryEntry[],
): ProviderRegistryEntry | undefined {
  return (
    (row.providerId ? getProviderById(row.providerId, registry) : undefined) ??
    findProviderByApiShapeAndBaseUrl(row.apiShape, row.base_url, registry)
  );
}

export function quickConnectProviders(
  registry: readonly ProviderRegistryEntry[] | undefined,
): ProviderRegistryEntry[] {
  return (registry ?? []).filter((p) => p.authMode === "oauth2");
}
