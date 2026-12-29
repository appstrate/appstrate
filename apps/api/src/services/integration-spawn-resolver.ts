// SPDX-License-Identifier: Apache-2.0

/**
 * Resolve `agent.dependencies.integrations[*]` into the
 * `IntegrationSpawnSpec` payloads the sidecar consumes at boot.
 *
 * For each integration the agent declares the resolver:
 *
 *   1. Verifies the integration package exists + is active in the
 *      run's space (`space_packages`).
 *   2. Reads the integration's manifest; the sidecar fetches the archive
 *      the spec names.
 *   3. Emits ONE spec per bound connection, decrypting each. A token about to expire is
 *      refreshed first when the runner reads it from its environment or a file
 *      ({@link fieldsForDelivery}).
 *   4. Materialises the `delivery.env` mapping into a flat env dict
 *      (one entry per env var, its `value` template rendered on the credential).
 *
 * Integrations that are declared but not active / not connected are
 * skipped here: the agent still spins up without the missing integration's
 * tools, unless it marks the integration `required`, which ends the run
 * (`run-launcher/in-process.ts`). That degradation is never silent: every
 * skip is returned to the caller as a {@link DroppedIntegration} so the run
 * pipeline can persist a `warning` step the operator (and the API) can
 * read back.
 */

import {
  decryptCredentialsToStringMap,
  decryptCredentialInputsToStringMap,
  resolveAfpsHttpDelivery,
} from "@appstrate/connect";
import type { AfpsHttpDelivery as ConnectAfpsHttpDelivery } from "@appstrate/connect";
import {
  displayAccountId,
  connectToolName,
  getAppstrateConnectMeta,
  getConnectToolNames,
  getIntegrationSourceKind,
  getLocalServer,
  getRemoteSource,
  isRuntimeBoundIntegration,
  getDeclaredLocalToolDefinitions,
  getLocalServerEnv,
  isUnauthenticatedIntegration,
  resolveEffectiveToolSelection,
  apiCallGrant,
  getApiCallConfigs,
  hiddenToolNames,
} from "@appstrate/core/integration";
import type {
  IntegrationManifest,
  ResolvedConnection,
  ResolvedConnectionMap,
} from "@appstrate/core/integration";
import { isToolsWildcard, parseManifestIntegrations } from "@appstrate/core/dependencies";
import type { ApiAccess } from "@appstrate/core/api-access";
import { effectiveMcpServerType, getMcpServerWorkspaceMount } from "@appstrate/core/mcp-server";
import { resultFileTools } from "@appstrate/core/mcp-result-file";
import type {
  IntegrationSpawnSpec,
  ApiCallSpec,
  UnavailableToolReason,
} from "@appstrate/core/sidecar-types";
import { OBSERVED_TOOLS_MAX_COUNT } from "@appstrate/core/sidecar-types";

import { UNAVAILABLE_INTEGRATION_REASONS } from "@appstrate/afps-runtime/bundle";
import { isHostUnboundedUriPattern } from "@appstrate/afps-shared/authorized-uris";
import { isVariableTemplate } from "@appstrate/afps-shared/connection-variables";
import { getErrorMessage } from "@appstrate/core/errors";
import { bounded } from "../lib/bounded.ts";
import { CREDENTIAL_FAILURE_SENTENCES } from "../lib/credential-failure.ts";
import { checkEgressUrl } from "../lib/egress-host-guard.ts";
import { logger } from "../lib/logger.ts";
import {
  approvedFingerprintsByTool,
  isClosedRemoteCatalog,
  namedToolSelection,
  declaredToolNames,
  loadToolPolicy,
  unblockedApprovedToolNames,
} from "./integration-tool-catalog.ts";
import {
  decryptStoredCredential,
  EncryptionKeyUnavailableError,
} from "../lib/stored-credential.ts";
import type { Actor } from "../lib/actor.ts";
import { cascadeVerdict } from "./integration-connection-resolver.ts";
import { isIntegrationActive, loadAccessibleConnectionById } from "./integration-connections.ts";
import { refreshConnectionCredential } from "./integration-token-refresh.ts";
import type { ConnectionVariables } from "./connect/connection-variables.ts";
import {
  fetchIntegrationManifest,
  type IntegrationManifestCache,
  type ResolvedIntegrationVersionMap,
} from "./integration-service.ts";
import {
  renderRemoteSource,
  syntheticToolNames,
  renderCredentialTemplate,
  buildConnectLogin,
  renderAuthAuthorizedUris,
  runnerEgressFor,
  parseFileMode,
  isSafeDeliveryFilePath,
  DEFAULT_DELIVERY_FILE_MODE,
  type AfpsManifestAuth,
} from "./integration-manifest-helpers.ts";
import { runnerGrants } from "./runner-grants.ts";
import { isSystemPackage } from "./system-packages.ts";
import type { SandboxEgress } from "@appstrate/core/sandbox-egress";

/** A requested network under the ceiling; a connection's `egress`, spread after, replaces deny-all. */
function networkUnder(
  sandboxEgress: SandboxEgress,
): Pick<IntegrationSpawnSpec, "network" | "egress"> {
  return sandboxEgress === "open"
    ? { network: "proxy" }
    : { egress: { authorizedUris: [], declaredUris: [], allowAllUris: false } };
}

interface ResolveIntegrationsInput {
  orgId: string;
  spaceId: string;
  /** The actor whose connections to lookup — `null` skips integration resolution entirely. */
  actor: Actor | null;
  /**
   * The agent's full manifest. Versions come from
   * `dependencies.integrations` (§4.1), tool/scope selections from the
   * top-level `integrations_configuration` block (§4.4, niveau 2 scope
   * model). The resolver propagates the per-id `tools[]` to
   * `IntegrationSpawnSpec.toolAllowlist`, enforced where the run's tools are exposed.
   */
  agentManifest: Record<string, unknown>;
  /** The kickoff snapshot (`runs.resolved_connections`), never re-picked here. */
  resolvedConnections?: ResolvedConnectionMap | null;
  /** The integrations the kickoff serves without a credential: one spec, no connection. */
  servedWithoutConnection?: readonly string[];
  /**
   * Per-call-graph memo for integration manifest fetches — threaded from the
   * run kickoff path (readiness → snapshot → here) so each integration's
   * manifest is SELECTed + Zod-parsed once per run trigger.
   */
  manifestCache?: IntegrationManifestCache;
  /**
   * The run's frozen integration versions (`runs.resolved_integration_versions`). A local
   * integration's spawn spec names the version whose archive the byte route serves (none when
   * frozen on its draft or the boot registry); a local integration absent from the map is
   * dropped, since the byte route would refuse its fetch.
   */
  integrationVersions: ResolvedIntegrationVersionMap;
  /** The operator's network ceiling a runner's requested network is granted under. */
  sandboxEgress: SandboxEgress;
}

/**
 * Machine-readable reason a declared integration did NOT make it into the
 * run's spawn set. One value per drop site in {@link resolveOne} — the run
 * marker persists it verbatim, so an operator reading the transcript gets the
 * same discrimination the server-side log has instead of a prose blob. The
 * keys of the agent-facing table, so a reason cannot lack its text, nor a text its reason.
 */
export type IntegrationDropReason = keyof typeof UNAVAILABLE_INTEGRATION_REASONS;

/** One declared integration the run will start WITHOUT, plus why. */
export interface DroppedIntegration {
  readonly integrationId: string;
  readonly reason: IntegrationDropReason;
  /**
   * Operator-facing detail when the reason alone is not actionable — the
   * thrown error's message, the unresolvable referenced package id, etc.
   * Omitted when `reason` already says everything.
   */
  readonly detail?: string;
  /** Which bound connection the drop is about; absent when the drop preceded binding. */
  readonly connectionLabel?: string;
}

/** A tool the agent selected that the run cannot expose, as `metadata.unavailable_tools` records it. */
export interface UnavailableSelectedTool {
  integrationId: string;
  name: string;
  reason: UnavailableToolReason;
}

/**
 * The resolver's full verdict: what will spawn, and what was declared but
 * will not. `dropped` is the degradation MARKER — a run that starts without
 * an integration it declared is otherwise indistinguishable from an agent
 * that simply never called that integration's tools.
 */
interface ResolveIntegrationSpawnsResult {
  readonly specs: IntegrationSpawnSpec[];
  readonly dropped: DroppedIntegration[];
  /** Selected `api_call`/`api_upload` tools the space blocks: removed here, so no run serves them. */
  readonly unavailable: UnavailableSelectedTool[];
  /** The addresses naming a host that each integration's `api_call`s may reach, rendered. */
  readonly apiAddresses: ReadonlyMap<string, readonly string[]>;
  /** The ceiling a spawned runner's requested network went under; absent when none requested one. */
  readonly sandboxEgress?: SandboxEgress;
}

type IntegrationDrop = Omit<DroppedIntegration, "integrationId">;

interface ResolveOneResult {
  readonly specs: readonly IntegrationSpawnSpec[];
  readonly drops: readonly IntegrationDrop[];
  readonly unavailable: readonly { name: string; reason: UnavailableToolReason }[];
  readonly apiAddresses?: readonly string[];
  readonly requestsNetwork?: true;
}

function drop(reason: IntegrationDropReason, detail?: string): ResolveOneResult {
  return {
    specs: [],
    drops: [{ reason, ...(detail !== undefined ? { detail } : {}) }],
    unavailable: [],
  };
}

/**
 * Why a remote MCP URL may not be opened, `null` when it may: the canonical egress guard with
 * the remote-MCP scheme tier — an operator-trusted internal host may use plain http (LAN
 * services routinely lack TLS), every other host must be https AND pass the DNS-aware SSRF
 * gate (private / loopback / link-local / cloud-metadata → blocked; fails closed). One shared
 * decision site, so this resolver cannot drift from the other egress paths. A URL rendered
 * from connection variables is user-supplied (AFPS §8.6): it gets no more trust than this.
 */
async function remoteUrlRefusal(
  integrationId: string,
  url: string,
  origin: "declared" | "rendered",
): Promise<string | null> {
  const egress = await checkEgressUrl(url, { requireHttpsForUntrustedHost: true });
  if (egress.ok) return null;
  const subject = `remote-source integration '${integrationId}'`;
  const verb = origin === "declared" ? "declares" : "renders for this connection";
  if (egress.reason === "invalid-url") return `${subject} ${verb} an invalid source.remote.url`;
  if (egress.reason === "blocked-scheme") {
    return `${subject} ${verb} a disallowed source.remote.url scheme (only https://, or http:// for an operator-trusted internal host)`;
  }
  const field = origin === "declared" ? "source.remote.url" : "rendered source.remote.url";
  return `${subject} ${field} host '${egress.hostname}' is blocked by the SSRF guard (${egress.detail})`;
}

/** `source.remote.url` rendered from one connection's variables (AFPS §7.12), egress-checked. */
async function renderConnectionRemoteUrl(
  integrationId: string,
  manifest: IntegrationManifest,
  variables: ConnectionVariables,
): Promise<{ url: string } | IntegrationDrop> {
  const remote = renderRemoteSource(manifest, variables);
  if (!remote) {
    return {
      reason: "remote_url_unrenderable",
      detail: `source.remote.url does not render from the connection's variables; reconnect '${integrationId}' with valid values`,
    };
  }
  const refusal = await remoteUrlRefusal(integrationId, remote.url, "rendered");
  if (refusal !== null) {
    logger.warn("remote MCP URL rendered for a connection is refused by the egress guard", {
      integrationId,
      detail: refusal,
    });
    return { reason: "remote_url_blocked", detail: refusal };
  }
  return { url: remote.url };
}

/**
 * Return one `IntegrationSpawnSpec` per connection bound to an integration that's (a) declared
 * on the agent, (b) active in the space, AND (c) connected by
 * the actor, ALONGSIDE one {@link DroppedIntegration} per integration that
 * failed any of those checks.
 *
 * Dropping is a deliberate degradation — the product supports running an
 * agent whose integrations are only partly connected (the pre-flight picker
 * models it explicitly via the readiness verdict's `error_code`), so this must not throw.
 * But the caller MUST carry `dropped` somewhere the user can see it;
 * `run-context-builder.ts` → `run-pipeline.ts` turns each entry into a run
 * log (`warn`, `info` for an unbound one). This function itself stays pure of DB writes so it remains
 * unit-testable without a run row.
 */
export async function resolveIntegrationSpawns(
  input: ResolveIntegrationsInput,
): Promise<ResolveIntegrationSpawnsResult> {
  const { orgId, spaceId, actor, agentManifest, resolvedConnections } = input;
  // No actor → no actor-scoped connections to resolve. Scheduled runs are
  // fail-fasted upstream when actor-less + integrations are declared
  // (scheduler.ts `isScheduleActorValid`, which disables the schedule and
  // records a VISIBLE failed run); request-triggered runs always carry an
  // actor (`getActor` is non-null), so this stays an empty return rather than
  // a throw.
  const nothing = { specs: [], dropped: [], unavailable: [], apiAddresses: new Map() };
  if (!actor) return nothing;

  const entries = parseManifestIntegrations(agentManifest);
  if (entries.length === 0) return nothing;
  // Resolve every declared integration concurrently — each resolution is an
  // independent chain of DB reads + storage fetch + credential decrypt, and
  // the sequential version paid their latencies back-to-back on the run
  // kickoff critical path. Declaration order is preserved by mapping then
  // compacting.
  const outcomes = await Promise.all(
    entries.map(async (entry): Promise<ResolveOneResult> => {
      try {
        return await resolveOne(
          entry.id,
          orgId,
          spaceId,
          actor,
          entry.tools,
          resolvedConnections?.[entry.id],
          input.servedWithoutConnection?.includes(entry.id) === true,
          entry.auth_key,
          entry.api_access,
          input.manifestCache,
          input.integrationVersions[entry.id],
          input.sandboxEgress,
        );
      } catch (err) {
        // Every failure (not active / not connected / unusable manifest) stays a
        // per-integration skip, a MARKED one: the reason travels back to the caller in
        // `dropped`.
        // A key missing from the keyring fails the run (503) rather than dropping the integration.
        if (err instanceof EncryptionKeyUnavailableError) throw err;
        // The server-side log stays: it carries `spaceId`, which the
        // run-visible marker does not, and it fires even for a caller that
        // ignores `dropped` — today only tests, `run-context-builder.ts` being
        // the sole production caller. The marker is additive, not a replacement.
        logger.warn("integration resolve failed; skipping", {
          integrationId: entry.id,
          spaceId,
          error: err instanceof Error ? err.message : String(err),
        });
        return drop("resolve_error", err instanceof Error ? err.message : String(err));
      }
    }),
  );

  const specs: IntegrationSpawnSpec[] = [];
  const dropped: DroppedIntegration[] = [];
  const unavailable: UnavailableSelectedTool[] = [];
  const apiAddresses = new Map<string, readonly string[]>();
  // Declaration order is preserved on every list (map-then-partition).
  outcomes.forEach((outcome, i) => {
    const integrationId = entries[i]!.id;
    specs.push(...outcome.specs);
    for (const entry of outcome.drops) dropped.push({ integrationId, ...entry });
    for (const tool of outcome.unavailable) unavailable.push({ integrationId, ...tool });
    if (outcome.apiAddresses) apiAddresses.set(integrationId, outcome.apiAddresses);
  });
  const requestsNetwork = outcomes.some((outcome) => outcome.requestsNetwork);
  return {
    specs,
    dropped,
    unavailable,
    apiAddresses,
    ...(requestsNetwork ? { sandboxEgress: input.sandboxEgress } : {}),
  };
}

/** One spec per bound connection; `toolAllowlist: undefined` is the §4.4 wildcard. */
async function resolveOne(
  integrationId: string,
  orgId: string,
  spaceId: string,
  actor: Actor,
  agentToolSelection: readonly string[] | "*" | undefined,
  boundConnections: readonly ResolvedConnection[] | undefined,
  servedWithoutConnection: boolean,
  requiredAuthKey: string | undefined,
  apiAccess: ApiAccess | undefined,
  manifestCache: IntegrationManifestCache | undefined,
  frozenVersion: ResolvedIntegrationVersionMap[string] | undefined,
  sandboxEgress: SandboxEgress,
): Promise<ResolveOneResult> {
  // (a) Package exists + integration type. The manifest is read through the
  // per-run `manifestCache`, which `resolveRunIntegrationVersions` seeds at
  // kickoff with the manifest AT the version the
  // `dependencies.integrations.<id>` pin resolved to (published / system /
  // draft-override). So this read honors the pin transparently. An unsatisfiable
  // integration pin already failed the run loud upstream, before we get here.
  const res = await fetchIntegrationManifest(integrationId, manifestCache);
  if (!res.ok) {
    switch (res.failure.kind) {
      case "not_found":
        logger.info("integration not found", { integrationId });
        return drop("not_found");
      case "not_integration":
        logger.warn("dependency declared as integration but package is different type", {
          integrationId,
          type: res.failure.actualType,
        });
        return drop("not_integration", `package type is '${res.failure.actualType}'`);
      case "invalid_manifest":
        // The one reason whose token says nothing an operator can act on:
        // "not_found" and "not_integration" each name a fact, but "the manifest
        // is invalid" is only a verdict. Carry the schema issues so the marker
        // names the offending field instead of sending them back to guess.
        logger.warn("integration manifest fails validation", {
          integrationId,
          issues: res.failure.issues,
        });
        return drop("invalid_manifest", res.failure.issues);
    }
  }
  const manifest = res.manifest;
  // The kickoff resolved no version of it: a package the organization cannot use.
  if (!frozenVersion) {
    logger.warn("integration has no frozen version; skipping", { integrationId });
    return drop("not_found", "the run resolved no version of it");
  }

  // Resolve the EFFECTIVE tool selection: the agent's explicit selection wins
  // (including `[]` "zero tools" and `"*"` wildcard); only an unspecified
  // selection (`undefined`) falls back to the integration's declared
  // `default_tools` (AFPS §4.4). Computed once here and used for both the
  // api_call filter (below) and the spec's `toolAllowlist` so the
  // default is honoured identically on both paths.
  const effectiveSelection = resolveEffectiveToolSelection(agentToolSelection, manifest);
  const wildcardSelection = isToolsWildcard(effectiveSelection);
  const exposesTools = wildcardSelection || !!effectiveSelection?.length;
  const verdict = cascadeVerdict(boundConnections, exposesTools);

  // Inert (no verdict from the cascade, no tool): nothing would start, switched on or off. A marked
  // absence — a run told to call one of its tools would otherwise look like one that never tried.
  if (verdict === "inert") return drop("no_tools_selected");

  // (b) Active in the space
  if (!(await isIntegrationActive(integrationId, spaceId))) {
    logger.info("integration not active in space; skipping", {
      integrationId,
      spaceId,
    });
    return drop("not_active");
  }
  const remote = getRemoteSource(manifest);
  if (remote?.transport === "sse") {
    return drop(
      "remote_source_invalid",
      "its server uses the SSE transport; only Streamable HTTP is supported",
    );
  }
  // `[]`: the cascade bound none on purpose — the run starts without it, tools or none.
  if (verdict === "unbound") return drop("unbound");

  // (c) Resolve connections + build spawnEnv from delivery.env mappings
  // AND httpDelivery from delivery.http.
  //
  // Note: bundle bytes are NOT inlined into the spec — the sidecar fetches
  // them via `GET /internal/integration-bundle/...` at boot because base64
  // encoding a typical (multi-MB) integration bundle blows past Linux's
  // env var size limit.
  //
  // api_call is the generic credential-injecting tool, declared via the
  // `_meta["dev.appstrate/api"]` vendor extension (orthogonal to source kind —
  // a `local`/`remote`/`none` integration may all expose it). Each opted-in
  // auth yields one tool; only those the selection grants are kept — all under
  // the AFPS §4.4 wildcard, else each picked api_call/api_upload pair (least
  // privilege: the catch-all tool is never auto-granted). `authorized_uris`
  // come from each api_call auth. Each api_call belongs to ONE auth: a spec
  // keeps only its connection's (below).
  // What the space decided about this integration's tools: blocked ones are hidden, a tool holding
  // an approval is offered only at an approved definition, and on a closed remote catalog an
  // undeclared tool the agent names needs one to be offered at all.
  const policy = await loadToolPolicy({ orgId, spaceId }, integrationId, manifest);
  const hiddenNames = hiddenToolNames(manifest);
  const withheldNames = new Set([...policy.blocks, ...hiddenNames]);
  const apiGrants = getApiCallConfigs(manifest).map((cfg) => ({
    cfg,
    ...apiCallGrant(cfg, effectiveSelection, withheldNames),
  }));
  // Never sent, so the run says here why they are missing. A name the manifest hides is a loss only
  // when the selection spells it.
  const lostApiTools = apiGrants
    .flatMap(({ lost }) => lost)
    .filter(
      (name) =>
        !hiddenNames.has(name) || (!wildcardSelection && effectiveSelection?.includes(name)),
    );
  const unavailableTools = lostApiTools.map((name) => ({
    name,
    reason: hiddenNames.has(name) ? ("hidden_tools" as const) : ("blocked_in_space" as const),
  }));
  const selectedApiCalls: ApiCallSpec[] = apiGrants
    .filter(({ call }) => call)
    .map(({ cfg, upload }) => {
      const auth = manifest.auths?.[cfg.authKey] as AfpsManifestAuth | undefined;
      return {
        authKey: cfg.authKey,
        toolName: cfg.toolName,
        authorizedUris: [...(auth?.authorized_uris ?? [])],
        ...(auth?.allow_all_uris ? { allowAllUris: true } : {}),
        ...(upload ? { uploadProtocols: cfg.uploadProtocols } : {}),
        ...(apiAccess ? { apiAccess } : {}),
      } satisfies ApiCallSpec;
    });
  const apiCallAuthKeys = new Set(selectedApiCalls.map((cfg) => cfg.authKey));
  // A selection made only of lost `api_call`/`api_upload` tools starts nothing, `required` or
  // not: no spec and no drop; the run reports the tools in `metadata.unavailable_tools`, which
  // marks it degraded.
  if (
    lostApiTools.length > 0 &&
    !wildcardSelection &&
    effectiveSelection?.every((name) => lostApiTools.includes(name))
  ) {
    return { specs: [], drops: [], unavailable: unavailableTools };
  }

  // ── Resolve the sidecar server spec from the AFPS `source`
  // discriminant. ──
  //   - remote → Streamable HTTP MCP (`{ url }`; spawn-mode is selected by
  //              `spec.sourceKind`, not `server.type`).
  //   - local  → the server is declared inline on the integration itself
  //              (`source.server`) and its payload ships in the integration's own
  //              archive: `{ type, entry_point }` plus the integration id (and the
  //              frozen version, when the run froze a published one) the byte route
  //              serves.
  //   - none   → serverless (no `server` in the spec; sidecar skips spawn).
  const sourceKind = getIntegrationSourceKind(manifest);
  const isRemoteHttp = sourceKind === "remote";
  let serverSpec:
    | {
        type?: string;
        entry_point?: string;
        url?: string;
        platformEndpoint?: true;
        version?: string;
      }
    | undefined;
  let perConnectionRemoteUrl = false;
  if (isRemoteHttp && isRuntimeBoundIntegration(manifest)) {
    // Its tools are the run's own, served in-process: the spec carries the
    // marker in place of the declared URL.
    serverSpec = { platformEndpoint: true };
  } else if (isRemoteHttp) {
    if (!remote) {
      // `getRemoteSource` validates both fields and reports neither.
      logger.warn("remote-source integration has an unusable source.remote; skipping", {
        integrationId,
        detail: 'requires a string `url` and `transport` of "streamable-http" | "sse"',
      });
      return drop("remote_source_invalid");
    }
    // P0-2 — SSRF floor on the remote MCP URL: the run opens a credential-bearing client
    // against it, so it is checked here, before it reaches the wire (see `remoteUrlRefusal`).
    // A URL template (AFPS §7.12) names a different upstream per connection: it is rendered and
    // checked per connection below, where a refusal drops that connection only.
    if (isVariableTemplate(remote.url)) {
      perConnectionRemoteUrl = true;
    } else {
      const refusal = await remoteUrlRefusal(integrationId, remote.url, "declared");
      if (refusal !== null) throw new Error(refusal);
    }
    // `server.type` is intentionally omitted — a remote spec is recognised by
    // `spec.sourceKind === "remote"`. Carrying `"http"` here would collide
    // with the AFPS `mcpServerTypeEnum` (`node|python|binary|uv`).
    serverSpec = perConnectionRemoteUrl ? {} : { url: remote.url };
  } else if (sourceKind === "local") {
    const localServer = getLocalServer(manifest);
    // The runtime this server actually spawns under: the Appstrate `_meta`
    // override, else the AFPS `source.server.type`. Decided by core so the
    // connect-login path (`connect/connect-run-launcher.ts`) cannot decide it
    // differently.
    const effectiveType = localServer ? effectiveMcpServerType(manifest) : undefined;
    if (!localServer || !effectiveType) {
      logger.warn("local-source integration has no runnable source.server; skipping", {
        integrationId,
      });
      return drop("local_server_not_runnable");
    }
    serverSpec = {
      type: effectiveType,
      entry_point: localServer.entry_point,
      // The version the byte route must serve. Absent for a system integration (boot
      // registry) and for a draft run (the draft files).
      ...(frozenVersion.source === "version" && frozenVersion.version
        ? { version: frozenVersion.version }
        : {}),
    };
  }
  // sourceKind === "none" (or unknown) → serverless, serverSpec stays undefined.

  // Peer discriminant for the sidecar's spawn-mode dispatch. Mirrors
  // `source.kind`; defaults to `"none"` when the manifest didn't declare a
  // recognised source (serverless fall-back — the sidecar skips spawn and
  // wires only the api_call tool(s), if any).
  const specSourceKind: "local" | "remote" | "none" = sourceKind ?? "none";

  // Once for the whole set: a malformed `_meta` workspace entry fails the integration.
  const workspaceMount =
    specSourceKind === "local" ? resolveWorkspaceMount(integrationId, manifest) : {};
  // Literal `source.server.mcp_config.env`, merged under each connection's `delivery.env`.
  const serverEnv = specSourceKind === "local" ? getLocalServerEnv(manifest) : {};
  // A system package's manifest and server ship in one release, and
  // `scripts/test/sandbox-mcp.test.ts` holds their definitions equal by fingerprint: only such a
  // manifest speaks for its server's tools (an organization's server may list fields a manifest
  // cannot declare, which its fingerprints cover).
  const declared =
    specSourceKind === "local" && isSystemPackage(integrationId)
      ? getDeclaredLocalToolDefinitions(manifest)
      : null;
  // Past the bound a listing is read with, nothing is announced from the declaration.
  const declaredTools = declared && declared.length <= OBSERVED_TOOLS_MAX_COUNT ? declared : null;
  const resultFiles = specSourceKind === "remote" ? resultFileTools(manifest) : undefined;
  // The run's size and a network, granted to a system package only.
  const grants = runnerGrants(integrationId, manifest);
  const networked = specSourceKind === "local" && grants.proxyNetwork;

  // What every spec of this integration shares; `server` differs per connection with a templated URL.
  const specBase = (server: typeof serverSpec) => ({
    integrationId,
    namespace: integrationId,
    sourceKind: specSourceKind,
    manifest: {
      name: manifest.name,
      version: manifest.version,
      ...(server ? { server: serverWire(server) } : {}),
    },
    ...workspaceMount,
    ...(declaredTools ? { declaredTools } : {}),
    ...(resultFiles ? { resultFiles } : {}),
    ...(networked ? networkUnder(sandboxEgress) : {}),
    ...(specSourceKind === "local" && grants.sized ? { sized: true as const } : {}),
  });
  const approvedByTool = approvedFingerprintsByTool(policy);
  const declaredNames = new Set(declaredToolNames(manifest));
  const closedRemote = isClosedRemoteCatalog(manifest);
  // A wildcard on a closed remote catalog is not "every tool the server lists": it is what the
  // manifest declares plus what the organization approved, named like an explicit selection.
  const closedWildcard = wildcardSelection && closedRemote;
  // The synthetic `api_call`/`api_upload` names are the platform's, granted by the selection of
  // their own, never named to the server.
  const platformTools = syntheticToolNames(manifest);
  const namedSelection = namedToolSelection(manifest, effectiveSelection, policy);
  // Checked against an approved definition when exposed: every exposed tool holding an approval
  // (under an open wildcard, every approved one), and every selected undeclared tool of a closed
  // remote catalog (`[]`: none approved).
  const gatedNames = (
    wildcardSelection && !closedWildcard
      ? [...unblockedApprovedToolNames(policy)]
      : namedSelection.filter(
          (name) => approvedByTool.has(name) || (closedRemote && !declaredNames.has(name)),
        )
  ).filter((name) => !platformTools.has(name));
  const approvedToolFingerprints = Object.fromEntries(
    gatedNames
      .slice(0, OBSERVED_TOOLS_MAX_COUNT)
      .map((name) => [name, approvedByTool.get(name) ?? []]),
  );
  // Past the bound a spec carries, a gated tool cannot be checked: it is withheld instead.
  const uncheckable = gatedNames.slice(OBSERVED_TOOLS_MAX_COUNT);
  // The tools a spec exposes. A login tool is its auth's, never the agent's.
  // Blocked by the space, not hidden by the manifest: a run is told so.
  const blockedSurface = policy.blocks.length > 0 ? { blockedTools: policy.blocks } : {};
  const fingerprintSurface =
    Object.keys(approvedToolFingerprints).length > 0 ? { approvedToolFingerprints } : {};
  const loginTools = getConnectToolNames(manifest);
  // A server's tool under a name of the platform's is never exposed, served to this run or not.
  const reservedNames = [...platformTools].filter((name) => !policy.blocks.includes(name));
  const hiddenTools = [...new Set([...hiddenNames, ...uncheckable, ...reservedNames])];
  const toolSurface = {
    ...(wildcardSelection && !closedWildcard
      ? {}
      : { toolAllowlist: namedSelection.filter((name) => !loginTools.includes(name)) }),
    ...(hiddenTools.length > 0 ? { hiddenTools } : {}),
    ...blockedSurface,
    ...fingerprintSurface,
  };

  // AFPS §7.2 — an unauthenticated integration binds no connection: one spec, nothing injected.
  // So does one the kickoff serves without a credential.
  if (isUnauthenticatedIntegration(manifest) || servedWithoutConnection) {
    return {
      specs: [
        {
          ...specBase(serverSpec),
          ...toolSurface,
          spawnEnv: serverEnv,
        } satisfies IntegrationSpawnSpec,
      ],
      drops: [],
      unavailable: unavailableTools,
      ...(networked ? { requestsNetwork: true as const } : {}),
    };
  }

  if (!boundConnections) {
    // The inert case left above: tools to expose and no verdict is a broken snapshot.
    throw new Error(
      `integration '${integrationId}' exposes tools but the run's connection snapshot binds no connection to it`,
    );
  }
  const apiAddresses: string[] = [];
  const outcomes = await Promise.all(
    boundConnections.map(async (pick): Promise<IntegrationSpawnSpec | IntegrationDrop> => {
      const deliveries = await resolveDeliveries(
        integrationId,
        spaceId,
        actor,
        manifest,
        pick.connectionId,
        apiCallAuthKeys,
        requiredAuthKey,
      );
      if ("reason" in deliveries) return { ...deliveries, connectionLabel: pick.label };
      let server = serverSpec;
      if (perConnectionRemoteUrl) {
        const rendered = await renderConnectionRemoteUrl(
          integrationId,
          manifest,
          deliveries.variables,
        );
        if ("reason" in rendered) return { ...rendered, connectionLabel: pick.label };
        server = { ...serverSpec, url: rendered.url };
      }
      const apiCalls = selectedApiCalls.filter((cfg) => cfg.authKey === deliveries.authKey);
      if (apiCalls.length > 0) apiAddresses.push(...deliveries.authorizedUris);
      return {
        ...specBase(server),
        connection: {
          id: pick.connectionId,
          label: pick.label,
          accountId: displayAccountId(pick.accountId),
        },
        ...(apiCalls.length > 0 ? { apiCalls } : {}),
        ...toolSurface,
        // `delivery.env` wins over the server's literal `mcp_config.env`.
        spawnEnv: { ...serverEnv, ...deliveries.spawnEnv },
        // Remote HTTP injects its own token.
        ...(deliveries.httpDelivery && !isRemoteHttp ? { httpDelivery: true as const } : {}),
        ...(deliveries.connectLogin ? { connectLogin: deliveries.connectLogin } : {}),
        ...(deliveries.fileMounts && Object.keys(deliveries.fileMounts).length > 0
          ? { fileMounts: deliveries.fileMounts }
          : {}),
        ...(deliveries.egress && !isRemoteHttp ? { egress: deliveries.egress } : {}),
      } satisfies IntegrationSpawnSpec;
    }),
  );

  // A partial set is never spawned: calls meant for a lost member would run on the survivor.
  const setIncomplete = outcomes.some((outcome) => "reason" in outcome) && outcomes.length > 1;
  const specs: IntegrationSpawnSpec[] = [];
  const drops: IntegrationDrop[] = [];
  for (const outcome of outcomes) {
    if ("reason" in outcome) drops.push(outcome);
    else if (!setIncomplete) specs.push(outcome);
    else {
      drops.push({
        reason: "bound_set_incomplete",
        connectionLabel: outcome.connection!.label,
        detail: `another connection bound to '${integrationId}' could not be delivered`,
      });
    }
  }
  return {
    // With no server and its `api_call` lost, a connection has nothing to start.
    specs: specs.filter(
      (spec) => spec.sourceKind !== "none" || spec.apiCalls || lostApiTools.length === 0,
    ),
    drops,
    unavailable: specs.length > 0 ? unavailableTools : [],
    apiAddresses: apiAddresses.filter((address) => !isHostUnboundedUriPattern(address)),
    ...(networked && specs.length > 0 ? { requestsNetwork: true as const } : {}),
  };
}

/** The spec's `manifest.server`: the fields the sidecar reads, those unset left out. */
function serverWire(
  server: NonNullable<IntegrationSpawnSpec["manifest"]["server"]>,
): NonNullable<IntegrationSpawnSpec["manifest"]["server"]> {
  return {
    ...(server.type ? { type: server.type } : {}),
    ...(server.entry_point ? { entry_point: server.entry_point } : {}),
    ...(server.version ? { version: server.version } : {}),
    ...(server.url ? { url: server.url } : {}),
    ...(server.platformEndpoint ? { platformEndpoint: true } : {}),
  };
}

/**
 * Render the optional `workspaceMount` field on the spawn spec from
 * the integration's `_meta["dev.appstrate/workspace"]`. The
 * core parser throws on malformed entries; that error propagates (with
 * integration context) so a bad manifest fails fast at run kickoff —
 * matching the caller's contract — rather than producing a silently
 * degraded spawn (runner with no workspace mount) the operator can't
 * diagnose.
 */
function resolveWorkspaceMount(
  integrationId: string,
  manifest: IntegrationManifest,
): { workspaceMount?: NonNullable<IntegrationSpawnSpec["workspaceMount"]> } {
  let mount: ReturnType<typeof getMcpServerWorkspaceMount>;
  try {
    mount = getMcpServerWorkspaceMount(manifest);
  } catch (err) {
    throw new Error(
      `Integration '${integrationId}': _meta.workspace is malformed — ${
        err instanceof Error ? err.message : String(err)
      }`,
      { cause: err },
    );
  }
  if (!mount) return {};
  return { workspaceMount: { mount: mount.mount, access: mount.access } };
}

interface ResolvedDeliveries {
  /** The auth the connection was made on — selects which api_call tools its spec carries. */
  authKey: string;
  /** The connection's variables (AFPS §7.12): `resolveOne` renders its remote URL from them. */
  variables: ConnectionVariables;
  /** The auth's `authorized_uris`, rendered for the connection. */
  authorizedUris: readonly string[];
  spawnEnv: Record<string, string>;
  /** The credential is injected over http; `resolveOne` copies it onto the spawn spec. */
  httpDelivery?: true;
  /**
   * AFPS §7.6 — materialised `delivery.files.<path>` entries. Each
   * value's `{$credential.<field>}` template is rendered against the
   * decrypted credential bag, base64-encoded for the JSON wire, and ferried
   * to the sidecar where the runtime adapter writes the file with the
   * declared POSIX mode (default `0400`).
   */
  fileMounts?: NonNullable<IntegrationSpawnSpec["fileMounts"]>;
  /**
   * Set when the chosen connection's auth is `connect.tool` + `runAt:
   * "run-start"`: the sidecar mints the session at boot by running the
   * login tool with the decrypted login secret. `resolveOne` copies this
   * onto `IntegrationSpawnSpec.connectLogin`.
   */
  connectLogin?: NonNullable<IntegrationSpawnSpec["connectLogin"]>;
  /** Local runner egress policy; `resolveOne` copies it onto `IntegrationSpawnSpec.egress`. */
  egress?: NonNullable<IntegrationSpawnSpec["egress"]>;
}

/** Longest a launch waits on a provider: past it, the run starts with the token it has. */
const LAUNCH_REFRESH_BUDGET_MS = 10_000;

/**
 * The credential fields to render a connection's deliveries from. A runner keeps for the whole run
 * what `delivery.env` and `delivery.files` hold at its start, so a token about to expire is
 * refreshed first; `delivery.http` and `api_call` refresh on each request. A refresh that fails or
 * outlasts `budgetMs` leaves the stored token, which may still be valid; one that finds the
 * credential dead drops the connection.
 */
export async function fieldsForDelivery(
  input: Omit<Parameters<typeof refreshConnectionCredential>[0], "trigger">,
  stored: Record<string, string>,
  budgetMs = LAUNCH_REFRESH_BUDGET_MS,
): Promise<{ fields: Record<string, string> } | IntegrationDrop> {
  const { env, files } = input.authDef.delivery ?? {};
  if (Object.keys({ ...env, ...files }).length === 0) return { fields: stored };

  const log = {
    integrationId: input.integrationId,
    authKey: input.connection.authKey,
    connectionId: input.connection.id,
  };
  try {
    const outcome = await bounded(
      refreshConnectionCredential({ ...input, trigger: { kind: "expiring" } }),
      budgetMs,
    );
    if (outcome === "timeout") {
      logger.warn("token refresh outlasted the launch budget; delivering the stored token", {
        ...log,
        budgetMs,
      });
      return { fields: stored };
    }
    if (outcome.status === "refreshed") return { fields: outcome.fields };
    if (outcome.status === "kept") return { fields: stored };
    logger.warn("integration credential not refreshed before the run", {
      ...log,
      outcome: outcome.status,
      cause: outcome.cause,
      detail: outcome.detail,
    });
    return outcome.status === "retry"
      ? { fields: stored }
      : { reason: "no_delivery", detail: CREDENTIAL_FAILURE_SENTENCES[outcome.cause] };
  } catch (err) {
    logger.warn("token refresh failed before the run; delivering the stored token", {
      ...log,
      error: getErrorMessage(err),
    });
    return { fields: stored };
  }
}

const NO_DELIVERY: IntegrationDrop = { reason: "no_delivery" };

/**
 * Delivery plan (env + http) for ONE bound connection, from its auth's `manifest.auths[X]`;
 * a drop when the row is no longer reachable or yields no usable delivery.
 */
async function resolveDeliveries(
  integrationId: string,
  spaceId: string,
  actor: Actor,
  manifest: IntegrationManifest,
  connectionId: string,
  apiCallAuthKeys: ReadonlySet<string>,
  requiredAuthKey: string | undefined,
): Promise<ResolvedDeliveries | IntegrationDrop> {
  const auths = (manifest.auths ?? {}) as Record<string, AfpsManifestAuth>;

  const row = await loadAccessibleConnectionById(
    connectionId,
    integrationId,
    requiredAuthKey ?? null,
    { spaceId, actor },
  );

  if (!row) {
    logger.info("bound connection no longer reachable; skipping delivery entries", {
      integrationId,
      actorType: actor.type,
      connectionId,
    });
    return NO_DELIVERY;
  }

  const auth = auths[row.authKey];
  if (!auth) {
    // The connection points at an authKey the manifest no longer declares
    // (renamed/removed since the connection was created). Skip — the
    // operator should clean up the orphan.
    logger.warn("resolved connection points at unknown authKey; skipping", {
      integrationId,
      authKey: row.authKey,
      connectionId: row.id,
    });
    return NO_DELIVERY;
  }

  const { variables } = row;

  // ─── connect.tool + run_at:"run-start" — store-the-secret acquisition ───
  // The injectable outputs plane is empty at rest: only the login secret was
  // persisted (NON-injectable `inputs`). The sidecar mints the session at
  // boot by running the integration's login tool with the decrypted secret.
  //
  // The run policy (`run_at`, `reauth_on`, `produces`) lives under
  // `connect._meta["dev.appstrate/connect"]`.
  if (
    auth.type === "custom" &&
    connectToolName(auth) !== undefined &&
    getAppstrateConnectMeta(auth.connect)?.run_at === "run-start"
  ) {
    const inputs = decryptStoredCredential(
      () => decryptCredentialInputsToStringMap(row.credentialsEncrypted),
      { integrationId, authKey: row.authKey, connectionId: row.id },
    );
    if (!inputs) return NO_DELIVERY;
    if (Object.keys(inputs).length === 0) {
      // No persisted login secret → treat as not-connected for this run.
      // Do NOT spawn a half-broken session.
      logger.info("run-start connect.tool connection has no persisted login secret; skipping", {
        integrationId,
        authKey: row.authKey,
      });
      return NO_DELIVERY;
    }
    const login = buildConnectLogin(row.authKey, auth, variables, inputs);
    if (!login) {
      // A run-start connect.tool auth without delivery.http has nothing to
      // inject the captured session into — the manifest is mis-declared.
      logger.warn("run-start connect.tool auth has no delivery.http; skipping", {
        integrationId,
        authKey: row.authKey,
      });
      return NO_DELIVERY;
    }
    return {
      authKey: row.authKey,
      variables,
      authorizedUris: login.connectLogin.authorizedUris,
      spawnEnv: {},
      // No live session exists yet: `runConnectLogin` installs it at boot
      // (`source.setSessionOutputs`) on the source this flag has the sidecar create.
      httpDelivery: true,
      connectLogin: login.connectLogin,
      ...(login.egress && getIntegrationSourceKind(manifest) === "local"
        ? { egress: login.egress }
        : {}),
    };
  }

  const stored = decryptStoredCredential(
    () => decryptCredentialsToStringMap(row.credentialsEncrypted),
    { integrationId, authKey: row.authKey, connectionId: row.id },
  );
  if (!stored) return NO_DELIVERY;
  const delivered = await fieldsForDelivery(
    { connection: row, integrationId, manifest, authDef: auth },
    stored,
  );
  if ("reason" in delivered) return delivered;
  const { fields } = delivered;

  const renderedUris = renderAuthAuthorizedUris(auth, fields, variables);
  const spawnEnv: Record<string, string> = {};
  let httpDelivery = false;
  const fileMounts: NonNullable<IntegrationSpawnSpec["fileMounts"]> = {};
  let resolvedAtLeastOne = false;

  // ─── delivery.env ───
  // AFPS: each entry carries a `{$credential.<field>}` value template, rendered
  // against the credential bag.
  //
  // The server's literal `mcp_config.env` is merged under these by the caller.
  const envMap = auth.delivery?.env;
  if (envMap && Object.keys(envMap).length > 0) {
    for (const [envKey, conf] of Object.entries(envMap)) {
      const value = renderCredentialTemplate(conf.value, fields, variables);
      if (value === null) {
        logger.info("delivery.env value template resolved empty on credentials", {
          integrationId,
          authKey: row.authKey,
          envKey,
        });
        continue;
      }
      spawnEnv[envKey] = value;
      resolvedAtLeastOne = true;
    }
  }

  // ─── delivery.files (AFPS §7.6, CC-5) ───
  // Each entry's `value` is a `{$credential.<field>}` template rendered
  // against the credential bag (same grammar as `delivery.env`); `mode` is
  // an octal-string POSIX permission (default `0400`). Used primarily for
  // mtls (client cert + key) but available for any auth whose credential
  // is file-shaped.
  //
  // Security: path keys MUST be absolute POSIX, MUST NOT contain `..`, MUST
  // NOT collapse to `/`. Unsafe paths are skipped with a warning rather
  // than aborting the integration — operator error in one path shouldn't
  // black-hole a multi-file mtls bundle.
  const filesMap = auth.delivery?.files;
  if (filesMap && Object.keys(filesMap).length > 0) {
    for (const [path, conf] of Object.entries(filesMap)) {
      if (!isSafeDeliveryFilePath(path)) {
        logger.warn("delivery.files path rejected by safety guard; skipping entry", {
          integrationId,
          authKey: row.authKey,
          path,
        });
        continue;
      }
      const value = renderCredentialTemplate(conf.value, fields, variables);
      if (value === null) {
        logger.info("delivery.files value template resolved empty on credentials", {
          integrationId,
          authKey: row.authKey,
          path,
        });
        continue;
      }
      // Parse + normalise mode. Manifest authors typically write `"0400"`,
      // `"0600"`, etc. — reject malformed strings rather than silently
      // applying a too-permissive default.
      let mode = DEFAULT_DELIVERY_FILE_MODE;
      if (conf.mode !== undefined) {
        const parsed = parseFileMode(conf.mode);
        if (parsed === null) {
          logger.warn("delivery.files mode unparseable; using default 0400", {
            integrationId,
            authKey: row.authKey,
            path,
            rawMode: conf.mode,
          });
        } else {
          mode = parsed;
        }
      }
      // Base64-encode the rendered bytes for the JSON wire. Use Bun's
      // `Buffer.from(...).toString("base64")` — Bun ships Node's Buffer
      // compat layer so this is fine in Bun, Node, and the test runner.
      const content_b64 = Buffer.from(value, "utf8").toString("base64");
      fileMounts[path] = { content_b64, mode };
      resolvedAtLeastOne = true;
    }
  }

  // ─── delivery.http ───
  const httpDecl = auth.delivery?.http;
  if (httpDecl) {
    const plan = resolveAfpsHttpDelivery(
      auth.type,
      fields,
      httpDecl as ConnectAfpsHttpDelivery,
      variables,
    );
    if (!plan) {
      logger.info("delivery.http produced no plan (auth missing required fields)", {
        integrationId,
        authKey: row.authKey,
        authType: auth.type,
      });
    } else {
      // A plan with a name but an empty value is a silent-no-op trap:
      // the MITM planner drops empty-value injections, so the credential
      // is never injected and upstream calls go out unauthenticated while the
      // run still "succeeds". This happens when `delivery.http.valueFrom` names
      // a credential field that is absent on the stored connection — typically a
      // key-casing mismatch (e.g. `apiKey` stored vs `api_key` declared). Surface
      // it loudly instead of letting it pass unnoticed. (`basic` builds its value
      // from username:password, so an empty value there is the same defect.)
      if (plan.name.length > 0 && plan.value.length === 0) {
        logger.warn(
          "delivery.http resolved an empty credential value — it will NOT be injected " +
            "(credential field missing/empty on the connection; check for a key-casing mismatch " +
            "against the manifest's credentials.schema)",
          {
            integrationId,
            authKey: row.authKey,
            authType: auth.type,
            connectionId: row.id,
            placement: plan.in,
            name: plan.name,
            valueTemplate: httpDecl.value ?? "<default>",
            storedFieldKeys: Object.keys(fields),
          },
        );
      }
      httpDelivery = true;
      resolvedAtLeastOne = true;
    }
  }

  // Local runner egress — mtls included: the CONNECT plane relays TLS blindly.
  const egress =
    getIntegrationSourceKind(manifest) === "local" && resolvedAtLeastOne
      ? runnerEgressFor(auth, renderedUris)
      : undefined;

  // An `api_call` needs no delivery: the credential proxy reads the connection itself on each call.
  if (!resolvedAtLeastOne && !apiCallAuthKeys.has(row.authKey)) return NO_DELIVERY;
  return {
    authKey: row.authKey,
    variables,
    authorizedUris: renderedUris,
    spawnEnv,
    ...(httpDelivery ? { httpDelivery: true as const } : {}),
    ...(Object.keys(fileMounts).length > 0 ? { fileMounts } : {}),
    ...(egress ? { egress } : {}),
  };
}
