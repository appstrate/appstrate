// SPDX-License-Identifier: Apache-2.0

import { requiredScopesForAgent } from "@appstrate/core/integration";
import type {
  AgentIntegrationEntry,
  IntegrationManifestAuth,
  IntegrationManifestView,
} from "../../hooks/use-integrations";

type ScopeCatalogEntry = NonNullable<IntegrationManifestAuth["scope_catalog"]>[number];

/** One auth's "+ Ajouter" with a choice of scopes. */
export interface ScopeTarget {
  packageId: string;
  authKey: string;
  manifest: IntegrationManifestView;
  choice: ScopeChoice;
}

/** Every connect requests `required_scopes ∪ requested`: the required ones are a fixed baseline, the rest of `scope_catalog` is the choice. */
export interface ScopeChoice {
  /** The required scopes to show, without those another one implies (`scope_catalog[].implies`). */
  baseline: string[];
  selectable: ScopeCatalogEntry[];
}

/** `null` when there is nothing to choose: not oauth2, no catalog, or an all-baseline catalog. */
export function scopeChoiceFor(auth: IntegrationManifestAuth | undefined): ScopeChoice | null {
  if (auth?.type !== "oauth2" || !auth.scope_catalog) return null;
  const required = auth.required_scopes ?? [];
  const selectable = auth.scope_catalog.filter((entry) => !required.includes(entry.value));
  if (selectable.length === 0) return null;
  const implied = new Set(
    auth.scope_catalog
      .filter((entry) => required.includes(entry.value))
      .flatMap((entry) => entry.implies ?? []),
  );
  return { baseline: required.filter((scope) => !implied.has(scope)), selectable };
}

/** The selectable scopes an agent's declaration needs on `authKey` (quick-fill); none if pinned to another auth. */
export function agentScopes(
  choice: ScopeChoice,
  manifest: IntegrationManifestView,
  authKey: string,
  entry: Pick<AgentIntegrationEntry, "tools" | "scopes" | "auth_key">,
): string[] {
  if (entry.auth_key !== undefined && entry.auth_key !== authKey) return [];
  const required = new Set(
    requiredScopesForAgent({
      manifest,
      authKey,
      agentTools: entry.tools,
      agentScopes: entry.scopes,
    }),
  );
  return choice.selectable.filter((e) => required.has(e.value)).map((e) => e.value);
}

/**
 * The hosted connect input. With a choice, the ticked scopes in catalog order, an empty list
 * asking for the baseline alone; without one, no `scopes`: the integration's default connection.
 */
export function connectPopupInput(
  target: { packageId: string; authKey: string; choice: ScopeChoice | null },
  ticked: readonly string[],
  forceAccountSelect: boolean,
): { packageId: string; authKey: string; scopes?: string[]; forceAccountSelect?: true } {
  const scopes = target.choice?.selectable
    .filter((e) => ticked.includes(e.value))
    .map((e) => e.value);
  return {
    packageId: target.packageId,
    authKey: target.authKey,
    ...(scopes ? { scopes } : {}),
    ...(forceAccountSelect ? { forceAccountSelect: true as const } : {}),
  };
}
