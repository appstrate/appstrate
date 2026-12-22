// Copyright 2025-2026 Appstrate
// SPDX-License-Identifier: Apache-2.0

import { parseScopedName } from "./naming.ts";
import { getErrorMessage } from "./errors";
import { isValidRange } from "./semver.ts";
import { readApiAccess, type ApiAccess } from "./api-access.ts";
import { API_META_KEY } from "./integration.ts";

// ─────────────────────────────────────────────
// Dependencies shape (manifest format)
// ─────────────────────────────────────────────

/**
 * Package dependency maps as declared in manifest.json (AFPS §4.1). Each
 * value is a bare semver range string — the maps declare which packages are
 * depended on and at what versions, nothing more. Per-integration agent
 * configuration lives in the top-level `integrations_configuration` map (one
 * {@link IntegrationConfiguration} per integration id, AFPS §4.4).
 */
export interface Dependencies {
  skills?: Record<string, string>;
  integrations?: Record<string, string>;
}

// ─────────────────────────────────────────────
// Retired dependency vocabulary (AFPS 1.x → 2.0)
// ─────────────────────────────────────────────

/**
 * The `dependencies` map keys the spec retired, each mapped to the guidance an author needs.
 * `tools` has no replacement key — a local MCP server is declared inline on its `local`
 * integration (`source.server`), which an integration dependency already pulls in; `providers`
 * was renamed to `integrations`.
 *
 * A table rather than a chain of per-key `if`s so the two directions that
 * consume it — the author-input rejection ({@link findRetiredDependencyKeys},
 * folded into `validateManifest`) and the import-time warning (API layer) —
 * can never enumerate a different set, and so adding a future retirement is
 * one line here.
 *
 * These keys are NOT closed out by the schema, and deliberately so: AFPS
 * mandates extensibility for objects it does not explicitly close (§10), so
 * `dependencies` stays a loose object and `dependencies._meta` remains legal.
 * The rejection below is a POLICY on author input, not a shape constraint —
 * which is what lets already-persisted manifests and published (immutable)
 * archives carrying a retired key keep validating, and therefore keep running.
 * See
 * {@link import("./validation.ts").RetiredDependencyKeysPolicy}.
 */
const RETIRED_DEPENDENCY_KEYS = {
  tools:
    "a local MCP server is declared inline on its integration (`source.server`); depend on that integration instead",
  providers: "renamed to `dependencies.integrations`",
} as const satisfies Record<string, string>;

/** A `dependencies` map key retired by AFPS 2.0. */
export type RetiredDependencyKey = keyof typeof RETIRED_DEPENDENCY_KEYS;

/** One retired `dependencies` key found on a manifest, with its replacement. */
export interface RetiredDependencyKeyUse {
  /** The retired key as it appears in the manifest (e.g. `"tools"`). */
  key: RetiredDependencyKey;
  /** What replaced it, as a sentence fragment for the refusal / warning message. */
  guidance: string;
}

/**
 * List the retired AFPS 1.x `dependencies` keys a manifest declares.
 *
 * Type-agnostic: every package type may carry `dependencies`, and the retired
 * spelling is equally inert on all of them ({@link RETIRED_DEPENDENCY_KEYS}).
 *
 * Pure and non-mutating: returns what was found, decides nothing. Callers
 * apply the direction-dependent policy — reject on author input, warn (never
 * rewrite) on already-persisted manifests.
 */
export function findRetiredDependencyKeys(manifest: unknown): RetiredDependencyKeyUse[] {
  if (typeof manifest !== "object" || manifest === null) return [];
  const deps = (manifest as { dependencies?: unknown }).dependencies;
  if (typeof deps !== "object" || deps === null || Array.isArray(deps)) return [];

  const found: RetiredDependencyKeyUse[] = [];
  for (const [key, guidance] of Object.entries(RETIRED_DEPENDENCY_KEYS)) {
    // `hasOwnProperty.call`, not `Object.hasOwn` — core is compiled against
    // the web app's older `lib` target too. Own-property only: an inherited
    // key was not authored.
    if (Object.prototype.hasOwnProperty.call(deps, key)) {
      found.push({ key: key as RetiredDependencyKey, guidance });
    }
  }
  return found;
}

/**
 * Strip the retired AFPS 1.x `dependencies` keys from an EDITABLE manifest.
 *
 * An agent whose draft carries a retired key (imported
 * from a bundle assembled out of a legacy published version, say) would
 * otherwise round-trip it forever, and the first save through the author path
 * — where the key is rejected — would fail on a field the editor cannot even
 * display. Normalising on LOAD makes the key disappear on the next save
 * instead, while typing one into a raw-JSON tab still surfaces the rejection.
 * Nothing is lost — the key is inert ({@link RETIRED_DEPENDENCY_KEYS}).
 *
 * Purely structural: no Zod round-trip, surviving keys keep their order, and
 * the input is returned by the SAME reference when there is nothing to drop.
 * An emptied `dependencies` is left as `{}` rather than deleted — `{}` is the
 * shape the editor itself mints for a fresh agent, so both writers agree.
 *
 * Forking or publishing an existing draft also applies this to the newly written
 * artifact. Published source versions keep their original manifest and digest.
 */
export function dropRetiredDependencyKeys(
  manifest: Record<string, unknown>,
): Record<string, unknown> {
  const found = findRetiredDependencyKeys(manifest);
  if (found.length === 0) return manifest;

  const deps = { ...(manifest.dependencies as Record<string, unknown>) };
  for (const { key } of found) delete deps[key];
  return { ...manifest, dependencies: deps };
}

/**
 * Wildcard literal for {@link IntegrationConfiguration.tools} / {@link
 * ManifestIntegrationEntry.tools} (AFPS §4.4). When set, the agent forgoes
 * per-tool selection and accepts every tool the upstream MCP server
 * advertises at runtime. Requires the referenced integration to declare
 * `allow_undeclared_tools: true` (validated downstream).
 */
export const TOOLS_WILDCARD = "*" as const;
export type ToolsWildcard = typeof TOOLS_WILDCARD;

/**
 * Per-integration agent configuration (AFPS §4.4), keyed by integration
 * dependency id. Each key MUST correspond to an entry in
 * `dependencies.integrations`. `tools` drives the runtime allowlist + OAuth
 * scope inference; `scopes` is the explicit escape hatch; `auth_key`
 * disambiguates a multi-auth integration; `required` marks the integration
 * as one the agent cannot run without.
 *
 * `tools` accepts the wildcard literal `"*"` to opt the agent into all
 * upstream tools (zero-trust preserved: the integration must opt in via
 * `allow_undeclared_tools: true`).
 */
export interface IntegrationConfiguration {
  tools?: string[] | ToolsWildcard;
  scopes?: string[];
  auth_key?: string;
  /** AFPS §4.4 — no run starts without a connection. Not the auth-level `_meta` `required`. */
  required?: boolean;
}

// ─────────────────────────────────────────────
// Dependency extraction from manifests
// ─────────────────────────────────────────────

/** A single parsed dependency entry with scope, name, type, and version range. */
export interface DepEntry {
  /** Scope with `@` prefix (e.g. "@myorg"). */
  depScope: string;
  /** Package name without scope (e.g. "my-skill"). */
  depName: string;
  /** The dependency category. */
  depType: "skill" | "integration";
  /** Semver version range (e.g. "^1.0.0"). */
  versionRange: string;
}

/**
 * Extract dependency entries from a manifest's `dependencies` field.
 * Parses scoped names from the skills and integrations
 * dependency maps. Per AFPS §4.1 each value is a bare semver range string.
 * Per-integration agent configuration (`tools`/`scopes`/`auth_key`) lives in
 * the top-level `integrations_configuration` map and is read via
 * {@link parseManifestIntegrations}.
 * @param manifest - Raw manifest object containing an optional `dependencies` field
 * @returns Array of parsed dependency entries
 * @throws Error if any dependency has an invalid scoped package name or a
 *         value whose shape doesn't match AFPS §4.1.
 */
export function extractDependencies(manifest: Record<string, unknown>): DepEntry[] {
  const dependencies = manifest.dependencies as Dependencies | undefined;

  if (!dependencies) return [];

  const deps: DepEntry[] = [];
  const { skills = {}, integrations = {} } = dependencies;

  const maps: [Record<string, string>, DepEntry["depType"]][] = [
    [skills, "skill"],
    [integrations, "integration"],
  ];

  for (const [map, depType] of maps) {
    for (const [fullName, raw] of Object.entries(map)) {
      const parsed = parseScopedName(fullName);
      if (!parsed) {
        throw new Error(`Invalid scoped package name: ${fullName}`);
      }
      if (typeof raw !== "string") {
        throw new Error(
          `Invalid dependency value for ${fullName}: expected a semver range string, got ${typeof raw}`,
        );
      }
      if (!isValidRange(raw)) {
        throw new Error(`Invalid semver range for ${depType} dependency "${fullName}": "${raw}"`);
      }
      deps.push({ depScope: `@${parsed.scope}`, depName: parsed.name, depType, versionRange: raw });
    }
  }

  return deps;
}

// ─────────────────────────────────────────────
// Configured dependencies (deps version + <kind>_configuration)
// ─────────────────────────────────────────────

/**
 * Resolved view of an integration declared on an agent manifest: the
 * version range from `dependencies.integrations[id]` (§4.1) merged with the
 * tool/scope/auth selection from `integrations_configuration[id]` (§4.4).
 *
 * `tools === undefined` and `tools === []` are DIFFERENT selections, and the
 * difference is load-bearing — do not collapse them. `undefined` means the
 * agent expressed no preference and inherits the integration's declared
 * `default_tools` (§4.4, resolved by `resolveEffectiveToolSelection` in
 * `./integration.ts`); `[]` is an explicit override that selects nothing.
 *
 * Neither is a shippable end state when it RESOLVES to nothing: an integration
 * declared with an empty effective selection exposes no callable tool, which
 * publish/import refuse (`no_tools_selected`) and which fails to start in a
 * run (a required one stops it). The way out is to select a tool or to drop
 * the `dependencies.integrations` entry.
 */
export interface ManifestIntegrationEntry {
  id: string;
  version: string;
  /**
   * Per-tool selection (§4.4) — either an array of tool names the agent
   * consumes, or the wildcard literal {@link TOOLS_WILDCARD} (`"*"`) to opt
   * the agent into all upstream tools. The wildcard form requires the
   * integration to declare `allow_undeclared_tools: true`.
   */
  tools?: string[] | ToolsWildcard;
  scopes?: string[];
  /**
   * AFPS §4.4 — selects which `auths.<key>` entry on the depended-on
   * integration this agent uses, when the integration declares multiple
   * auth methods. `undefined` lets the runtime pick per existing resolver
   * cascade (any accessible connection on the integration).
   */
  auth_key?: string;
  /** See {@link IntegrationConfiguration.required}. */
  required?: boolean;
  /** The agent's limit on `api_call` (`_meta["dev.appstrate/api"]`); `undefined` = no limit. */
  api_access?: ApiAccess;
}

/** Type guard — `tools` field is the AFPS wildcard literal. */
export function isToolsWildcard(value: unknown): value is ToolsWildcard {
  return value === TOOLS_WILDCARD;
}

function toToolsField(value: unknown): string[] | ToolsWildcard | undefined {
  if (isToolsWildcard(value)) return TOOLS_WILDCARD;
  if (!Array.isArray(value)) return undefined;
  return value.filter((s): s is string => typeof s === "string");
}

function toStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((s): s is string => typeof s === "string");
}

function pickString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** The dependency maps that a top-level `<kind>_configuration` map refines, by the same ids. */
type ConfiguredDependencyKind = "skills" | "integrations";

/** Each declared dependency of one kind, with its range and its stored configuration. */
function readConfiguredDependencies(
  manifest: Record<string, unknown>,
  kind: ConfiguredDependencyKind,
): { id: string; version: string; config: Record<string, unknown> }[] {
  const configMap = asRecord(manifest[`${kind}_configuration`]);
  return Object.entries(asRecord(asRecord(manifest.dependencies)[kind])).flatMap(([id, version]) =>
    typeof version === "string"
      ? [{ id, version: version || "*", config: asRecord(configMap[id]) }]
      : [],
  );
}

/**
 * Replace the dependencies of one kind: ranges in `dependencies.<kind>`, options in
 * `<kind>_configuration`. `configure` edits a copy of the stored configuration, so the keys it does
 * not model (`_meta`, extensions) are kept; an empty or undeclared configuration is dropped. No entry
 * writes no key, so a manifest without `dependencies` stays as it was.
 */
function writeConfiguredDependencies<E extends { id: string; version: string }>(
  manifest: Record<string, unknown>,
  kind: ConfiguredDependencyKind,
  entries: readonly E[],
  configure: (config: Record<string, unknown>, entry: E) => void,
): void {
  const configKey = `${kind}_configuration`;
  const previous = asRecord(manifest[configKey]);
  const versionMap: Record<string, string> = {};
  const configMap: Record<string, Record<string, unknown>> = {};

  for (const entry of entries) {
    if (!entry.id) continue;
    versionMap[entry.id] = entry.version || "*";
    const config = { ...asRecord(previous[entry.id]) };
    configure(config, entry);
    if (Object.keys(config).length > 0) configMap[entry.id] = config;
  }

  // Replaced, never edited in place: the caller may share the nested object with another manifest.
  const { [kind]: _replaced, ...others } = asRecord(manifest.dependencies);
  if (Object.keys(versionMap).length > 0) manifest.dependencies = { ...others, [kind]: versionMap };
  else if (manifest.dependencies) manifest.dependencies = others;
  if (Object.keys(configMap).length > 0) manifest[configKey] = configMap;
  else delete manifest[configKey];
}

/** A skill declared on an agent manifest: its range and how a run loads it. */
export interface ManifestSkillEntry {
  id: string;
  version: string;
  /** Announced at start and read when needed, instead of loaded whole in the system prompt. */
  on_demand?: boolean;
}

/** The skills an agent manifest declares: `dependencies.skills` and `skills_configuration`. */
export function parseManifestSkills(manifest: Record<string, unknown>): ManifestSkillEntry[] {
  return readConfiguredDependencies(manifest, "skills").map(({ id, version, config }) => ({
    id,
    version,
    on_demand: typeof config.on_demand === "boolean" ? config.on_demand : undefined,
  }));
}

/** Write skill entries back to a manifest; the stored keys an entry does not model are kept. */
export function writeManifestSkills(
  manifest: Record<string, unknown>,
  entries: readonly ManifestSkillEntry[],
): void {
  writeConfiguredDependencies(manifest, "skills", entries, (config, entry) => {
    if (entry.on_demand === true) config.on_demand = true;
    else delete config.on_demand;
  });
}

/**
 * Resolve an agent manifest's per-integration configuration.
 *
 * The version range comes from `dependencies.integrations.<id>` (a bare
 * semver range string, §4.1). The tool/scope/auth selection comes from the
 * top-level `integrations_configuration.<id>` map (§4.4).
 *
 * `dependencies.integrations` is the canonical "is this integration declared"
 * gate: an integration with no dependency entry is dropped, and any
 * `integrations_configuration` entry without a matching dependency is
 * ignored here (it is rejected at manifest validation).
 */
export function parseManifestIntegrations(
  manifest: Record<string, unknown>,
): ManifestIntegrationEntry[] {
  return readConfiguredDependencies(manifest, "integrations").map(({ id, version, config }) => ({
    id,
    version,
    tools: toToolsField(config.tools),
    scopes: toStringArray(config.scopes),
    auth_key: pickString(config.auth_key),
    required: typeof config.required === "boolean" ? config.required : undefined,
    api_access: readApiAccess(config),
  }));
}

/**
 * Collect the ids of every dependency a run may legitimately override via
 * `dependency_overrides` — bundled **skills** (`buildAgentPackage`) and spawned
 * **integrations** (`resolveRunIntegrationVersions`). The single source of truth
 * for the run-path override KEY gate, so skills and integrations are never
 * enumerated independently at the call site.
 *
 * Intentionally LENIENT (mirrors the two underlying readers): skills come from
 * `dependencies.skills` keys verbatim, integrations from
 * {@link parseManifestIntegrations}.
 */
export function collectOverridableDependencyIds(manifest: Record<string, unknown>): Set<string> {
  const deps = (manifest.dependencies ?? {}) as { skills?: Record<string, unknown> };
  const ids = new Set<string>();
  for (const id of Object.keys(deps.skills ?? {})) {
    if (id) ids.add(id);
  }
  for (const entry of parseManifestIntegrations(manifest)) {
    ids.add(entry.id);
  }
  return ids;
}

/**
 * Write integration entries back to a manifest in the AFPS split form:
 * the semver range goes to `dependencies.integrations.<id>` (a bare string,
 * §4.1) and the per-integration configuration goes to
 * `integrations_configuration.<id>` (§4.4), merged onto the stored one: modelled keys are set or
 * removed, any other key (`_meta`, extensions) kept; an empty or undeclared configuration is dropped.
 */
export function writeManifestIntegrations(
  manifest: Record<string, unknown>,
  entries: readonly ManifestIntegrationEntry[],
): void {
  writeConfiguredDependencies(manifest, "integrations", entries, (config, e) => {
    const known: Record<keyof IntegrationConfiguration, unknown> = {
      tools:
        e.tools === undefined
          ? undefined
          : isToolsWildcard(e.tools)
            ? TOOLS_WILDCARD
            : [...e.tools],
      scopes: e.scopes && e.scopes.length > 0 ? [...e.scopes] : undefined,
      auth_key: e.auth_key || undefined,
      required: e.required === true ? true : undefined,
    };
    for (const [key, value] of Object.entries(known)) {
      if (value === undefined) delete config[key];
      else config[key] = value;
    }
    const meta = { ...asRecord(config._meta) };
    if (e.api_access === undefined) delete meta[API_META_KEY];
    else meta[API_META_KEY] = e.api_access;
    if (Object.keys(meta).length > 0) config._meta = meta;
    else delete config._meta;
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Result of circular dependency detection. */
export interface CycleCheckResult {
  /** Whether a circular dependency was detected. */
  hasCycle: boolean;
  /** The cycle path if found, e.g. ["@a/pkg", "@b/pkg", "@a/pkg"]. */
  cyclePath?: string[];
  /** Errors encountered while resolving transitive dependencies. */
  resolveErrors: string[];
}

/**
 * BFS-based circular dependency detection.
 * @param publishingId — The package being published/installed (e.g. "@scope/name")
 * @param directDeps — Its direct dependencies
 * @param resolveDeps — Async callback to fetch transitive deps of a package
 */
export async function detectCycle(
  publishingId: string,
  directDeps: DepEntry[],
  resolveDeps: (scope: string, name: string) => Promise<DepEntry[]>,
): Promise<CycleCheckResult> {
  const resolveErrors: string[] = [];

  // Fast path: self-reference
  for (const dep of directDeps) {
    const depId = `${dep.depScope}/${dep.depName}`;
    if (depId === publishingId) {
      return { hasCycle: true, cyclePath: [publishingId, depId], resolveErrors };
    }
  }

  // BFS traversal
  const visited = new Set<string>();
  const parent = new Map<string, string>();
  const queue: string[] = directDeps.map((d) => `${d.depScope}/${d.depName}`);

  for (const depId of queue) {
    parent.set(depId, publishingId);
  }

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);

    // Parse scope/name from the key (format: "@scope/name")
    const slashIdx = current.indexOf("/", 1); // skip @ prefix
    if (slashIdx === -1) continue;
    const scope = current.slice(0, slashIdx);
    const name = current.slice(slashIdx + 1);

    let transitiveDeps: DepEntry[];
    try {
      transitiveDeps = await resolveDeps(scope, name);
    } catch (err) {
      resolveErrors.push(`Failed to resolve deps for ${current}: ${getErrorMessage(err)}`);
      continue;
    }

    for (const dep of transitiveDeps) {
      const depId = `${dep.depScope}/${dep.depName}`;

      if (depId === publishingId) {
        // Reconstruct cycle path
        const path: string[] = [publishingId];
        let node: string | undefined = current;
        const chain: string[] = [];
        while (node && node !== publishingId) {
          chain.unshift(node);
          node = parent.get(node);
        }
        path.push(...chain, depId);
        return { hasCycle: true, cyclePath: path, resolveErrors };
      }

      if (!visited.has(depId)) {
        queue.push(depId);
        if (!parent.has(depId)) {
          parent.set(depId, current);
        }
      }
    }
  }

  return { hasCycle: false, resolveErrors };
}
