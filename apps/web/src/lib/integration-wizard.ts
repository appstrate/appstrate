// SPDX-License-Identifier: Apache-2.0

// The guided addition of an integration from an MCP server URL. Nothing of the wizard is stored:
// its step is read from the package.

import { bumpVersion, compareVersionsDesc, isValidVersion } from "@appstrate/core/semver";
import { CONNECTION_META_KEY } from "@appstrate/core/integration";
import { getSource } from "../components/integration-editor/utils";
import type { paths } from "../api/schema";
import { fileTextOperation, packageUpdateBody } from "./package-file-drafts";
import {
  INTEGRATION_DOC,
  manifestConnectionOptional,
  mergeServerIdentity,
} from "./integration-server-sync";
import type { ToolAdmission, ToolPolicy } from "./integration-tool-policy";

export type DiscoveryResult =
  paths["/api/integrations/discover"]["post"]["responses"][200]["content"]["application/json"];
type DiscoveredManifest = DiscoveryResult["manifest"];

/** Whether a field of the proposal was read from the server or inferred. */
export type Provenance = "detected" | "guessed";

export type WizardEdits = Pick<DiscoveredManifest, "display_name" | "name">;

/** The proposal's `auths` replace the defaults' API key auth; none (AFPS §7.2) drops it. */
export function integrationCreationManifest(
  defaults: Record<string, unknown>,
  proposal: DiscoveredManifest,
  edits: WizardEdits,
  icon?: string,
): Record<string, unknown> {
  const { auths: _defaultAuths, ...base } = defaults;
  return {
    ...(proposal.auths === undefined ? base : defaults),
    ...proposal,
    display_name: edits.display_name.trim(),
    name: edits.name.trim(),
    ...(icon ? { icon } : {}),
  };
}

/**
 * What the review holds: the proposal, the user's edits, « Se connecter seulement si nécessaire »,
 * and per auth of {@link wizardScopeChoices} the catalog scopes ticked as `required_scopes`.
 */
export interface WizardReview {
  result: DiscoveryResult;
  edits: WizardEdits;
  icon: string | undefined;
  signInWhenNeeded: boolean;
  requiredScopes: Record<string, string[]>;
}

/**
 * Unchecked by default: discovery cannot tell a server whose tools answer without an account from
 * one that refuses every call, as both list their tools anonymously. The scopes start as
 * discovered.
 */
export function wizardReview(result: DiscoveryResult): WizardReview {
  const { display_name, name, icon } = result.manifest;
  const requiredScopes = Object.fromEntries(
    wizardScopeChoices(result.manifest).map(({ authKey, required }) => [authKey, required]),
  );
  return { result, edits: { display_name, name }, icon, signInWhenNeeded: false, requiredScopes };
}

interface WizardScopeEntry {
  value: string;
  label?: string;
  description?: string;
}

/** An oauth2 auth whose `scope_catalog` the review lists, with its discovered `required_scopes`. */
interface WizardScopeChoice {
  authKey: string;
  catalog: WizardScopeEntry[];
  required: string[];
}

interface ScopedAuth {
  type?: unknown;
  scope_catalog?: WizardScopeEntry[];
  required_scopes?: string[];
}

/** Where an auth's credential goes: one address, or every address of an origin (`origin/**`). */
export type CredentialTarget = { kind: "exact"; url: string } | { kind: "origin"; origin: string };

export function credentialTargets(auth: { authorized_uris?: unknown }): CredentialTarget[] {
  const uris = Array.isArray(auth.authorized_uris) ? auth.authorized_uris : [];
  return uris
    .filter((uri): uri is string => typeof uri === "string")
    .map((uri) =>
      uri.endsWith("/**")
        ? { kind: "origin", origin: uri.slice(0, -3) }
        : { kind: "exact", url: uri },
    );
}

/** The proposal's oauth2 auths declaring a `scope_catalog`. */
export function wizardScopeChoices(manifest: { auths?: object }): WizardScopeChoice[] {
  return Object.entries((manifest.auths ?? {}) as Record<string, ScopedAuth>).flatMap(
    ([authKey, auth]) =>
      auth.type === "oauth2" && auth.scope_catalog?.length
        ? [{ authKey, catalog: auth.scope_catalog, required: auth.required_scopes ?? [] }]
        : [],
  );
}

/** `scope` ticked or unticked on `authKey`, the others kept. */
export function toggleRequiredScope(
  requiredScopes: Record<string, string[]>,
  authKey: string,
  scope: string,
  checked: boolean,
): Record<string, string[]> {
  const current = requiredScopes[authKey] ?? [];
  return {
    ...requiredScopes,
    [authKey]: checked
      ? [...new Set([...current, scope])]
      : current.filter((value) => value !== scope),
  };
}

/**
 * Each listed auth requires exactly its ticked catalog scopes, in catalog order; none is valid: a
 * connection then requests only what is chosen when connecting. `scope_catalog` is kept whole.
 */
export function withRequiredScopes(
  manifest: Record<string, unknown>,
  requiredScopes: Record<string, string[]>,
): Record<string, unknown> {
  const auths = manifest.auths as Record<string, ScopedAuth> | undefined;
  if (!auths) return manifest;
  const updated = Object.entries(requiredScopes).flatMap(([key, ticked]) => {
    const auth = auths[key];
    if (!auth?.scope_catalog) return [];
    const required = auth.scope_catalog.map((e) => e.value).filter((v) => ticked.includes(v));
    return [[key, { ...auth, required_scopes: required }] as const];
  });
  if (updated.length === 0) return manifest;
  return { ...manifest, auths: { ...auths, ...Object.fromEntries(updated) } };
}

/**
 * Offered when the server listed its tools without a credential (`authentication_from_metadata`)
 * and the checked manifest is one core reads as an optional connection.
 */
export function offersSignInWhenNeeded(result: DiscoveryResult): boolean {
  return (
    result.warnings.some((w) => w.code === "authentication_from_metadata") &&
    manifestConnectionOptional(withConnectionChoice({ ...result.manifest }, true))
  );
}

/** The manifest « Créer » sends for `review`. */
export function reviewedManifest(
  defaults: Record<string, unknown>,
  review: WizardReview,
): Record<string, unknown> {
  return withConnectionChoice(
    withRequiredScopes(
      integrationCreationManifest(defaults, review.result.manifest, review.edits, review.icon),
      review.requiredScopes,
    ),
    review.signInWhenNeeded,
  );
}

/** Checked, the proposal's connection requirement becomes `optional`. */
export function withConnectionChoice(
  manifest: Record<string, unknown>,
  signInWhenNeeded: boolean,
): Record<string, unknown> {
  if (!signInWhenNeeded) return manifest;
  const { _meta } = manifest as { _meta?: object };
  return { ...manifest, _meta: { ..._meta, [CONNECTION_META_KEY]: { requirement: "optional" } } };
}

export type WizardAuthKind = "oauthAuto" | "oauthAdmin" | "apiKey" | "other";

export function wizardAuthKind(auth: unknown): WizardAuthKind {
  const { type, token_endpoint_auth_method } = (auth ?? {}) as Record<string, unknown>;
  if (type === "api_key") return "apiKey";
  if (type !== "oauth2") return "other";
  // A public client is registered at connect time (RFC 7591); any other needs a registered one.
  return token_endpoint_auth_method === "none" ? "oauthAuto" : "oauthAdmin";
}

export type IntegrationWizardStep =
  "notRemote" | "inactive" | "connect" | "publish" | "loading" | "tools" | "ready";

export type ProxyConnectionStatus =
  paths["/api/integrations/{packageId}"]["get"]["responses"][200]["content"]["application/json"]["proxy_connection"]["status"];

/**
 * `must_choose` gets its choice where a call is made (the server read, an agent); `not_required` (AFPS §7.2) and `optional` have
 * nothing to connect first. A never-published integration (`not_published`) hides the
 * connection's own verdict, which the proxy cannot judge before the first publish, so the step
 * reads whether an account exists, or « Continuer sans compte »; the publish step follows.
 */
function connectionProceeds(
  status: ProxyConnectionStatus,
  connected: boolean,
  withoutAccount: boolean,
): boolean {
  if (status === "not_published") return connected || withoutAccount;
  return (
    status === "ready" ||
    status === "must_choose" ||
    status === "not_required" ||
    status === "optional"
  );
}

/** Before the first publish, whose verdict says `optional` afterwards, the manifest tells. */
export function offersWithoutAccount(
  status: ProxyConnectionStatus,
  manifest: Record<string, unknown>,
): boolean {
  return status === "not_published" && manifestConnectionOptional(manifest);
}

/** Why the connect step cannot move on, and whether connecting an account of one's own helps. */
export type ConnectBlocker =
  | "none"
  | "reconnect"
  | "reconnectImposed"
  | "notPermitted"
  | "notPermittedImposed"
  | "defaultUnavailable"
  | "unusable"
  | "unusableImposed"
  | "proxyClosed";

/**
 * Connecting is offered only where a connection of the caller's own can change the verdict: never
 * under an imposed connection, past an org default that binds first, without the permission, or
 * in a space that closes the credential proxy outside a run.
 */
export function connectBlocker(verdict: { status: ProxyConnectionStatus; imposed: boolean }): {
  blocker: ConnectBlocker;
  offerConnect: boolean;
} {
  switch (verdict.status) {
    case "needs_reconnection":
      return verdict.imposed
        ? { blocker: "reconnectImposed", offerConnect: false }
        : { blocker: "reconnect", offerConnect: true };
    case "unusable":
      return verdict.imposed
        ? { blocker: "unusableImposed", offerConnect: false }
        : { blocker: "unusable", offerConnect: true };
    case "not_permitted":
      return {
        blocker: verdict.imposed ? "notPermittedImposed" : "notPermitted",
        offerConnect: false,
      };
    case "default_unavailable":
      return { blocker: "defaultUnavailable", offerConnect: false };
    case "proxy_closed":
      return { blocker: "proxyClosed", offerConnect: false };
    default:
      return { blocker: "none", offerConnect: true };
  }
}

interface IntegrationWizardFacts {
  remote: boolean;
  active: boolean;
  published: boolean;
  connection: ProxyConnectionStatus;
  /** An account exists on some auth, or the integration declares none. */
  connected: boolean;
  /** « Continuer sans compte », offered by {@link offersWithoutAccount}. */
  withoutAccount: boolean;
  /** Where the tools stand once a version is published ({@link wizardToolsPhase}). */
  tools: WizardToolsPhase;
}

/** Published, the tools say whether a decision is still asked for. */
export function integrationWizardStep(facts: IntegrationWizardFacts): IntegrationWizardStep {
  if (!facts.remote) return "notRemote";
  if (!facts.active) return "inactive";
  if (!connectionProceeds(facts.connection, facts.connected, facts.withoutAccount))
    return "connect";
  if (!facts.published) return "publish";
  if (facts.tools === "loading") return "loading";
  return facts.tools === "settled" ? "ready" : "tools";
}

/**
 * Where the published integration's tools stand for this reader:
 *   - `loading`: not known yet whether there is anything to decide;
 *   - `settled`: nothing to decide here;
 *   - the others are what the tools step shows: the server being read, never read, the policy that
 *     failed to load, the tools waiting, or only the refusals of the last decision.
 */
export type WizardToolsPhase =
  "loading" | "settled" | "reading" | "unread" | "unavailable" | "waiting" | "refused";

export interface WizardToolsFacts {
  /** The reader decides for the organization. */
  decides: boolean;
  /** The server can be listed and its catalog is not open: a tool is allowed by a decision. */
  governed: boolean;
  /** The integration's detail still predates the publication. */
  settling: boolean;
  /** This session's read of the server. */
  read: "idle" | "pending" | "failed";
  /** A listing of the server is stored. */
  listed: boolean;
  /** `waiting`: the tools a decision can approve. */
  policy: "loading" | "failed" | { rule: ToolAdmission; waiting: number };
  /** The decision is being written, the refresh of the policy included. */
  deciding: boolean;
  /** The last decision left tools the server refused to approve. */
  refused: boolean;
  /** « Décider plus tard ». */
  later: boolean;
}

export function wizardToolsPhase(facts: WizardToolsFacts): WizardToolsPhase {
  const { read, policy } = facts;
  if (!facts.decides || !facts.governed || facts.later)
    return facts.settling ? "loading" : "settled";
  if (facts.deciding) return "waiting";
  if (read === "pending") return "reading";
  if (policy === "failed") return "unavailable";
  // Once this session read the server the step is on screen: it keeps its place.
  if (policy === "loading" || facts.settling) return read === "idle" ? "loading" : "reading";
  if (policy.waiting > 0) return "waiting";
  if (facts.refused) return "refused";
  // Under `auto` a listing would leave nothing to decide.
  return facts.listed || policy.rule === "auto" ? "settled" : "unread";
}

/** What « Intégration prête » says of the tools. */
export type WizardToolsOutcome =
  | { kind: "unknown" | "open" | "unread" | "none" }
  | { kind: "decided"; allowed: number; blocked: number; waiting: number };

export function wizardToolsOutcome(facts: {
  /** The organization's policy; absent for a reader who does not decide, or not loaded. */
  policy: Pick<ToolPolicy, "tools"> | undefined;
  /** The catalog is open (`allow_undeclared_tools`): every tool is callable. */
  open: boolean;
  /** Whether the server was listed; `null` for a server that cannot be. */
  listed: boolean | null;
}): WizardToolsOutcome {
  if (facts.open) return { kind: "open" };
  if (!facts.policy) return { kind: "unknown" };
  const count = (status: ToolPolicy["tools"][number]["organization_status"]) =>
    facts.policy!.tools.filter((tool) => tool.organization_status === status).length;
  const counts = {
    allowed: count("available"),
    blocked: count("blocked"),
    waiting: count("pending"),
  };
  if (counts.allowed + counts.blocked + counts.waiting > 0) return { kind: "decided", ...counts };
  if (facts.listed === null) return { kind: "unknown" };
  return { kind: facts.listed ? "none" : "unread" };
}

/** Known for sure: an agent given the integration would have nothing to call. */
export function noToolCallable(outcome: WizardToolsOutcome): boolean {
  if (outcome.kind === "decided") return outcome.allowed === 0;
  return outcome.kind === "unread" || outcome.kind === "none";
}

export function isRemoteSource(manifest: Record<string, unknown>): boolean {
  return getSource(manifest).kind === "remote";
}

/** A remote integration whose first version is not published, for a caller who may finish it. */
export function needsWizardFinish(facts: {
  manifest: Record<string, unknown>;
  published: boolean;
  homeWritable: boolean;
  canOpenWizard: boolean;
}): boolean {
  return (
    facts.homeWritable && facts.canOpenWizard && !facts.published && isRemoteSource(facts.manifest)
  );
}

/** The wizard's address: it creates in the one space `wizardAddress` names (`SPACE_SCOPE`). */
export function wizardResumePath(wizardAddress: string, packageId: string): string {
  return `${wizardAddress}?${new URLSearchParams({ package: packageId })}`;
}

/** The draft's own version until a publish, then the next minor — never below the draft's. */
export function wizardPublishVersion(facts: {
  published: boolean;
  publishedVersion: unknown;
  draftVersion: unknown;
}): string | null {
  const draft =
    typeof facts.draftVersion === "string" && isValidVersion(facts.draftVersion)
      ? facts.draftVersion
      : null;
  if (!facts.published) return draft;
  const next =
    typeof facts.publishedVersion === "string"
      ? bumpVersion(facts.publishedVersion, "minor")
      : null;
  if (!next) return null;
  return draft && compareVersionsDesc(draft, next) < 0 ? draft : next;
}

/** The wizard publishes at its own step; the manual way creates as every dialog does. */
export function wizardCreateBody(manifest: Record<string, unknown>, way: "guided" | "manual") {
  return way === "guided" ? { manifest, publish: false as const } : { manifest };
}

/**
 * A documentation the wizard did not write is never touched: the file is deleted only when THIS
 * session wrote it and the user has since declined it. `written` is the next save's input.
 */
export function docsChoice(state: {
  include: boolean;
  instructions: string | null;
  written: boolean;
}): { instructions: string | null; removeDocs: boolean; written: boolean } {
  const instructions = state.include ? state.instructions : null;
  if (instructions) return { instructions, removeDocs: false, written: true };
  const removeDocs = state.written && !state.include;
  return { instructions: null, removeDocs, written: state.written && !removeDocs };
}

/**
 * The draft save before the publish: the version, the identity the server proposes where the
 * draft's is empty, and the server's instructions as `INTEGRATION.md`. It declares no tool: each
 * tool the server lists follows the organization's admission rule, while declaring one would trust
 * it by name for good.
 */
export function wizardPublishBody(
  draft: Record<string, unknown>,
  choice: {
    version: string;
    /** The identity read's manifest; absent when it could not be read. */
    proposed?: Record<string, unknown>;
    instructions?: string | null;
    removeDocs?: boolean;
  },
) {
  const identified = choice.proposed ? mergeServerIdentity(draft, choice.proposed).manifest : draft;
  return packageUpdateBody({
    manifest: { ...identified, version: choice.version },
    operations: choice.instructions
      ? [fileTextOperation(INTEGRATION_DOC, choice.instructions)]
      : choice.removeDocs
        ? [{ op: "delete", path: INTEGRATION_DOC }]
        : undefined,
  });
}
