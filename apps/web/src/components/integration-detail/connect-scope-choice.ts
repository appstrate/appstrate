// SPDX-License-Identifier: Apache-2.0

import {
  defaultConnectionScopes,
  expandScopesGranted,
  getApiCallConfigs,
  readDefaultTools,
  requiredScopesForAgent,
  scopesContributedByTools,
} from "@appstrate/core/integration";
import type {
  AgentIntegrationEntry,
  IntegrationManifestAuth,
  IntegrationManifestView,
} from "../../hooks/use-integrations";
import { blockedToolNames, type CatalogRow } from "../../lib/integration-tool-policy";

type ScopeCatalogEntry = NonNullable<IntegrationManifestAuth["scope_catalog"]>[number];

/** One auth's "+ Ajouter" with a choice of scopes. */
export interface ScopeTarget {
  packageId: string;
  authKey: string;
  manifest: IntegrationManifestView;
  choice: ScopeChoice;
  /** The integration's resolved tool catalog (`tool_catalog` of its detail). */
  tools: readonly CatalogTool[];
}

type CatalogTool = CatalogRow & { description?: string | null };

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

/** The selectable scopes an agent's declaration needs on `authKey`; none if pinned to another auth. */
export function agentScopes(
  { choice, manifest, authKey, tools }: Omit<ScopeTarget, "packageId">,
  entry: Pick<AgentIntegrationEntry, "tools" | "scopes" | "auth_key">,
): string[] {
  if (entry.auth_key !== undefined && entry.auth_key !== authKey) return [];
  const required = new Set(
    requiredScopesForAgent({
      manifest,
      authKey,
      agentTools: entry.tools,
      agentScopes: entry.scopes,
      blockedTools: blockedToolNames(tools),
    }),
  );
  return choice.selectable.filter((e) => required.has(e.value)).map((e) => e.value);
}

/** A tool the dialog offers: one whose use needs selectable scopes on this auth. */
export interface ToolOption {
  name: string;
  description?: string;
  scopes: string[];
  /** One of the integration's `default_tools`. */
  isDefault: boolean;
}

/**
 * The catalog tools that need a selectable scope on `authKey`. A tool needing none is always
 * usable, so it is no choice; nor is a blocked one, which nothing can call. An `api_upload` companion goes with its `api_call`.
 */
export function toolOptions(target: Omit<ScopeTarget, "packageId">): ToolOption[] {
  const { manifest, authKey, choice } = target;
  const selectable = new Set(choice.selectable.map((e) => e.value));
  const companions = new Set(getApiCallConfigs(manifest).map((c) => c.uploadToolName));
  const defaults = readDefaultTools(manifest);
  const blockedTools = blockedToolNames(target.tools);
  return target.tools
    .filter((tool) => !companions.has(tool.name))
    .map((tool) => ({
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      scopes: scopesContributedByTools({
        manifest,
        authKey,
        agentTools: [tool.name],
        blockedTools,
      }).filter((s) => selectable.has(s)),
      isDefault: defaults === "*" || (defaults?.includes(tool.name) ?? false),
    }))
    .filter((tool) => tool.scopes.length > 0);
}

/** What ticks scopes in the dialog besides the person: a chosen tool, agent or permission set. */
export interface ScopeSource {
  /** Unique in the dialog: {@link toolSourceId} for a tool, {@link scopeSetSourceId} for a set, the package id for an agent. */
  id: string;
  label: string;
  scopes: string[];
}

export const toolSourceId = (toolName: string) => `tool:${toolName}`;

export const scopeSetSourceId = (scopeSetId: string) => `set:${scopeSetId}`;

const toolSource = (tool: ToolOption): ScopeSource => ({
  id: toolSourceId(tool.name),
  label: tool.name,
  scopes: tool.scopes,
});

/**
 * What the dialog holds. A scope is ticked when the person or a chosen source holds it and the
 * person has not unticked it against a source: removing a source then unticks only what it
 * alone brought, and a source missing a scope it needs is known as such.
 */
export interface ScopeSelection {
  /** Ticked by hand, or from the start without a tool of the list behind them. */
  manual: string[];
  /** Unticked by hand while a chosen source needs them. */
  dropped: string[];
  sources: ScopeSource[];
}

/** The integration's default connection: its default tools chosen, their scopes ticked. */
export function initialSelection(target: Omit<ScopeTarget, "packageId">): ScopeSelection {
  const sources = toolOptions(target)
    .filter((tool) => tool.isDefault)
    .map(toolSource);
  const held = new Set(sources.flatMap((source) => source.scopes));
  const defaults = defaultConnectionScopes(
    target.manifest,
    target.authKey,
    blockedToolNames(target.tools),
  );
  return {
    manual: target.choice.selectable
      .map((e) => e.value)
      .filter((s) => defaults.includes(s) && !held.has(s)),
    dropped: [],
    sources,
  };
}

/** The selectable scopes a permission set holds, as a source; its unknown or baseline scopes cannot be ticked. */
export function scopeSetSource(
  choice: ScopeChoice,
  set: { id: string; name: string; scopes: readonly string[] },
): ScopeSource {
  return {
    id: scopeSetSourceId(set.id),
    label: set.name,
    scopes: choice.selectable.filter((e) => set.scopes.includes(e.value)).map((e) => e.value),
  };
}

/** The default connection with the requested permission set chosen, as a request opens the dialog; without the set (lost, or not offered any more) the plain default. */
export function initialSelectionForRequest(
  target: Omit<ScopeTarget, "packageId">,
  set: { id: string; name: string; scopes: readonly string[] } | undefined,
): ScopeSelection {
  const base = initialSelection(target);
  return set ? toggleSource(base, scopeSetSource(target.choice, set)) : base;
}

/** A selection of exactly these scopes, by hand: what the permission set editor opens on. */
export function selectionFromScopes(
  choice: ScopeChoice,
  scopes: readonly string[],
): ScopeSelection {
  return {
    manual: choice.selectable.filter((e) => scopes.includes(e.value)).map((e) => e.value),
    dropped: [],
    sources: [],
  };
}

const needs = (selection: ScopeSelection, scope: string) =>
  selection.sources.some((source) => source.scopes.includes(scope));

export function tickedScopes(selection: ScopeSelection): string[] {
  const held = new Set([...selection.manual, ...selection.sources.flatMap((a) => a.scopes)]);
  return [...held].filter((scope) => !selection.dropped.includes(scope));
}

export function toggleScope(selection: ScopeSelection, scope: string): ScopeSelection {
  const without = (list: string[]) => list.filter((s) => s !== scope);
  if (tickedScopes(selection).includes(scope)) {
    return {
      ...selection,
      manual: without(selection.manual),
      dropped: needs(selection, scope) ? [...selection.dropped, scope] : selection.dropped,
    };
  }
  return needs(selection, scope)
    ? { ...selection, dropped: without(selection.dropped) }
    : { ...selection, manual: [...selection.manual, scope] };
}

/** Choosing a source ticks everything it needs, a scope unticked earlier included. */
function addSource(selection: ScopeSelection, source: ScopeSource): ScopeSelection {
  return {
    ...selection,
    dropped: selection.dropped.filter((s) => !source.scopes.includes(s)),
    sources: [...selection.sources.filter((a) => a.id !== source.id), source],
  };
}

function removeSource(selection: ScopeSelection, sourceId: string): ScopeSelection {
  const next = { ...selection, sources: selection.sources.filter((a) => a.id !== sourceId) };
  return { ...next, dropped: next.dropped.filter((s) => needs(next, s)) };
}

export function toggleSource(selection: ScopeSelection, source: ScopeSource): ScopeSelection {
  return selection.sources.some((s) => s.id === source.id)
    ? removeSource(selection, source.id)
    : addSource(selection, source);
}

export const toggleTool = (selection: ScopeSelection, tool: ToolOption) =>
  toggleSource(selection, toolSource(tool));

/** What the ticked scopes grant: them and every scope they imply, as the server judges coverage. */
export function coveredScopes(
  selection: ScopeSelection,
  target: Pick<ScopeTarget, "manifest" | "authKey">,
): ReadonlySet<string> {
  return new Set(expandScopesGranted(tickedScopes(selection), target.manifest, target.authKey));
}

/** The scopes a chosen source needs that are no longer ticked, nor implied by a ticked one. */
export function missingScopes(
  selection: ScopeSelection,
  covered: ReadonlySet<string>,
  sourceId: string,
): string[] {
  const source = selection.sources.find((s) => s.id === sourceId);
  return source
    ? source.scopes.filter((s) => selection.dropped.includes(s) && !covered.has(s))
    : [];
}

/** A tool the person did not choose that the ticked scopes make usable all the same. */
export function isToolIncluded(
  selection: ScopeSelection,
  covered: ReadonlySet<string>,
  tool: ToolOption,
): boolean {
  return (
    !selection.sources.some((s) => s.id === toolSourceId(tool.name)) &&
    tool.scopes.every((s) => covered.has(s))
  );
}

/**
 * The hosted connect input. With a choice, the ticked scopes in catalog order, an empty list
 * asking for the baseline alone; without one, no `scopes`: the integration's default connection.
 */
export function connectPopupInput(
  target: { packageId: string; authKey: string; choice: ScopeChoice | null },
  ticked: readonly string[],
): { packageId: string; authKey: string; scopes?: string[] } {
  const scopes = target.choice?.selectable
    .filter((e) => ticked.includes(e.value))
    .map((e) => e.value);
  return {
    packageId: target.packageId,
    authKey: target.authKey,
    ...(scopes ? { scopes } : {}),
  };
}
