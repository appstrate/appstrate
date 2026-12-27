// SPDX-License-Identifier: Apache-2.0

/**
 * The typed tools of a remote MCP integration outside a run: its `tools/list` and one
 * `tools/call` (`mcp-over-proxy.ts`), over the credential proxy with the connection the proxy's
 * selection picks first, or, for an unauthenticated integration (AFPS §7.2), directly, with no
 * connection at all.
 */

import {
  createMcpHttpClient,
  headerParameters,
  isRequestTimeout,
  sanitiseToolDescriptor,
  stripReservedResultMeta,
  toolDefinitionFingerprint,
  type AppstrateMcpClient,
  type AppstrateTool,
  type CallToolResult,
  type ToolDescriptorReduction,
} from "@appstrate/mcp-transport";
import { untilAborted } from "@appstrate/runner-pi";
import { createCache } from "@appstrate/core/cache";
import { getErrorMessage } from "@appstrate/core/errors";
import type { UnavailableToolReason } from "@appstrate/core/sidecar-types";
import {
  allowsUndeclaredTools,
  getRemoteSource,
  isUnauthenticatedIntegration,
  resolveIntegrationToolCatalog,
  type IntegrationManifest,
} from "@appstrate/core/integration";
import { isVariableTemplate } from "@appstrate/afps-shared/connection-variables";
import type { Actor } from "../../lib/actor.ts";
import type { ConnectOfferPolicy } from "../../lib/connect-offer-policy.ts";
import { findCause } from "@appstrate/core/error-cause";
import { ApiError, conflict, notFound, type ResolutionFieldError } from "../../lib/errors.ts";
import { logger } from "../../lib/logger.ts";
import { isProxyRefusal, proxyProblem } from "../../lib/proxy-status.ts";
import type { SpaceScope } from "../../lib/scope.ts";
import { MAX_TOOL_DECLARATIONS_BYTES } from "../../lib/tool-limits.ts";
import { trackAudit } from "../audit.ts";
import { attachConnectOffers } from "../connect/preflight-connect-offer.ts";
import {
  assertIntegrationActive,
  assertPlacedInOwnSpace,
  selectConnection,
  type ConnectionSelection,
  type ProxyReach,
} from "../integration-connections.ts";
import { renderRemoteSource, syntheticToolNames } from "../integration-manifest-helpers.ts";
import {
  readIntegrationManifestForProxy,
  type ResolvedIntegrationVersion,
} from "../integration-service.ts";
import {
  approvedFingerprintsByTool,
  loadToolPolicy,
  resolveEffectiveToolCatalog,
  type ToolSpacePolicy,
  toolBlockedInSpace,
  unblockedApprovedToolNames,
} from "../integration-tool-catalog.ts";
import { recordToolSnapshot } from "../integration-tool-snapshots.ts";
import { ProxyCallError } from "./core.ts";
import { assertActiveOutsideRun, noConnectionMessage } from "./integration-resolver.ts";
import {
  directMcpOperation,
  isCredentialRejection,
  listToolPages,
  mcpServerFailure,
  proxiedMcpOperation,
  untrustedText,
  type McpOperation,
  type RemoteAccess,
} from "./mcp-over-proxy.ts";
import type { ProxyCaller } from "./call-journal.ts";

/**
 * The deadlines, kept under an MCP client's 60 s request timeout. `call_integration_tool`
 * resolves its tool by name (`resolveMs`, a cold catalog not read by then leaves its declared
 * names), then calls it (`callMs`): 5 + 45 = 50 s, the rest left to the platform's own reads. A
 * search waits up to `listingMs` for every server; each cold `tools/list` runs under its own
 * `listMs` and is cached for the next listing.
 */
const TIMEOUTS = { listMs: 10_000, listingMs: 20_000, resolveMs: 5_000, callMs: 45_000 } as const;
let timeouts: Record<keyof typeof TIMEOUTS, number> = TIMEOUTS;

/** @internal Test-only. Shortens the deadlines; with no argument, restores them. */
export function _setRemoteToolTimeoutsForTesting(next?: Partial<typeof timeouts>): void {
  timeouts = { ...TIMEOUTS, ...next };
}

export function listingDeadline(resolving: boolean): AbortSignal {
  return AbortSignal.timeout(resolving ? timeouts.resolveMs : timeouts.listingMs);
}

const CATALOG_TTL_MS = 5 * 60 * 1000;
/** Per replica, at most 64 MiB of catalogs; one evicted is listed again on its next use. */
const MAX_CACHED_CATALOGS = 128;

/** A sanitised descriptor and the steps that brought it within the schema budget. */
interface SanitisedTool {
  tool: AppstrateTool;
  reduced: ToolDescriptorReduction[];
  /** Of the descriptor as listed, before sanitising: what the organization approves. */
  fingerprint: string;
  /** Of the descriptor as listed too: the parameters a call mirrors as headers. */
  mirrored: AppstrateTool["inputSchema"];
}

interface ReadCatalog {
  tools: SanitisedTool[];
  truncated: boolean;
}

/**
 * Holds no credential and decides no access: read only with a connection the selection chose, or
 * without one (an unauthenticated integration, an optional connection served without one, or a
 * server read with nothing in reach), a catalog then the same for every caller.
 */
const catalogCache = createCache<ReadCatalog>({
  name: "remote-integration-tools",
  ttlMs: CATALOG_TTL_MS,
  max: MAX_CACHED_CATALOGS,
});

/**
 * A reconnect may rewrite the variables the URL is rendered from: the URL is in the key. Without
 * a connection (`-`), the catalog is shared by the organization's callers.
 */
function remoteCatalogKey(entry: {
  orgId: string;
  connectionId: string | null;
  integrationId: string;
  version: string;
  url: string;
}): string {
  return `${entry.orgId}:${entry.connectionId ?? "-"}:${entry.integrationId}@${entry.version}:${entry.url}`;
}

/** @internal Test-only: a variable heads a rendered host, which no loopback test server can be. */
export const _remoteCatalogKeyForTesting = remoteCatalogKey;

export interface RemoteToolsCaller {
  scope: SpaceScope;
  actor: Actor;
  reach: ProxyReach;
  caller: ProxyCaller;
  /** The caller's request, or a listing's wait: its end ends a tool call and a wait for a catalog. */
  signal: AbortSignal;
  /** Set when the caller asked for connect links: a selection refusal then carries them. */
  connectOffers: ConnectOfferPolicy | null;
}

type RemoteToolsInput = Omit<RemoteToolsCaller, "caller"> & {
  integrationId: string;
  /** A run that acts for itself answers no request. */
  caller: Omit<ProxyCaller, "requestId"> & { requestId: string | null };
};

export function streamableRemote(integrationId: string, manifest: IntegrationManifest) {
  const source = manifest.source;
  if (source?.kind !== "remote") {
    throw new ApiError({
      status: 422,
      code: "integration_not_remote",
      title: "Not a Remote Integration",
      detail: `Integration '${integrationId}' is not backed by a remote MCP server.`,
    });
  }
  if (source.remote.transport === "sse") {
    throw new ApiError({
      status: 422,
      code: "sync_transport_unsupported",
      title: "Transport Not Supported",
      detail: `Integration '${integrationId}' uses the SSE transport; only Streamable HTTP servers are supported.`,
    });
  }
  return manifest;
}

/** The published manifest of an active remote integration over Streamable HTTP, for a call outside a run. */
export async function loadStreamableRemote(
  scope: SpaceScope,
  integrationId: string,
): Promise<IntegrationManifest> {
  await assertActiveOutsideRun(scope, integrationId);
  const loaded = await readIntegrationManifestForProxy(integrationId, scope.orgId, null);
  if (!loaded.ok) throw notFound(`Integration '${integrationId}' has no published version`);
  return streamableRemote(integrationId, loaded.manifest);
}

/**
 * The caller's connection, selected as `proxyCall` selects it (for `tool` when given), and the
 * server URL rendered from its variables (AFPS §7.12). An unauthenticated integration binds no
 * connection (`null`): one named is refused before any exchange. Nor does an optional connection
 * served without one (the resolver's rule), nor a `serverRead` with nothing in reach, unless
 * the URL is built from a connection's variables.
 */
export async function resolveRemoteConnection(
  input: Pick<RemoteToolsInput, "scope" | "actor" | "reach" | "integrationId" | "connectOffers"> & {
    connectionId?: string;
    /** `IntegrationRequirement.serverRead` */
    serverRead?: boolean;
  },
  manifest: IntegrationManifest,
  tool?: string,
): Promise<ResolvedRemote> {
  const unauthenticated = isUnauthenticatedIntegration(manifest);
  const serverRead =
    input.serverRead === true && !isVariableTemplate(getRemoteSource(manifest)?.url);
  const selection: ConnectionSelection | null = unauthenticated
    ? null
    : await selectConnection(input.integrationId, manifest, input.connectionId ?? null, {
        spaceId: input.scope.spaceId,
        actor: input.actor,
        reach: input.reach,
        naming: "connection_id",
        ...(tool !== undefined ? { tool } : {}),
        ...(serverRead ? { serverRead } : {}),
      }).catch(async (err: unknown) => {
        throw await withConnectOffers(err, input);
      });
  if (unauthenticated && input.connectionId)
    throw connectionIdRefusedWithoutAuth(input.integrationId);
  const connection = selection?.row ?? null;
  if (selection && !connection && !selection.servedWithoutConnection) {
    throw proxyProblem(
      "credential_not_found",
      noConnectionMessage({
        integrationId: input.integrationId,
        reach: input.reach,
        ...(input.connectionId ? { connectionId: input.connectionId } : {}),
        connectionNaming: "connection_id",
      }),
      input.connectionId ? "connection_id" : undefined,
    );
  }
  const remote = renderRemoteSource(manifest, connection?.variables ?? null);
  if (!remote) {
    throw new ApiError({
      status: 422,
      code: "remote_url_unrenderable",
      title: "Server URL Does Not Render",
      detail: `Integration '${input.integrationId}' builds its server URL from the connection's variables, and they do not render it; reconnect with valid values.`,
    });
  }
  return {
    connectionId: connection?.id ?? null,
    url: remote.url,
    access: remoteAccess(selection, manifest),
  };
}

function remoteAccess(
  selection: ConnectionSelection | null,
  manifest: IntegrationManifest,
): RemoteAccess {
  if (!selection) return { kind: "unauthenticated" };
  if (selection.servedWithoutConnection) {
    const connect = selection.notConnected;
    const auth = connect.auth_key ? manifest.auths?.[connect.auth_key] : undefined;
    return { kind: "served_without_connection", connect, auth };
  }
  return { kind: "connection" };
}

/** The connection a call goes through (`null`: none, `access` saying why) and the server URL. */
type ResolvedRemote = { connectionId: string | null; url: string; access: RemoteAccess };

/** A `connection_id` named for an unauthenticated integration, which binds none. */
export function connectionIdRefusedWithoutAuth(integrationId: string): ApiError {
  return proxyProblem(
    "credential_not_found",
    `Integration '${integrationId}' declares no authentication and binds no connection: call it without \`connection_id\`.`,
    "connection_id",
  );
}

/** `err` with a connect offer on each item a connect clears, under the caller's opt-in. */
export async function withConnectOffers<E>(
  err: E,
  input: Pick<RemoteToolsInput, "scope" | "actor" | "connectOffers">,
): Promise<E | ApiError> {
  const policy = input.connectOffers;
  if (!policy || !(err instanceof ApiError) || !err.fieldErrors?.length) return err;
  const errors = await attachConnectOffers({
    errors: err.fieldErrors as ResolutionFieldError[],
    scope: input.scope,
    actor: input.actor,
    policy,
  });
  return err.with({ errors });
}

/**
 * The catalog's `"*"` selection, less the `api_call` tools the platform itself serves, and what the
 * space blocked. A tool holding an approval, declared or not, on a closed or an open catalog, is
 * offered only when `listed` shows it at an approved definition; `listed` unread, never.
 */
export function offeredRemoteToolNames(
  manifest: IntegrationManifest,
  listed:
    readonly (Pick<AppstrateTool, "name" | "description"> & { fingerprint?: string })[] | undefined,
  policy: ToolSpacePolicy,
): Set<string> {
  const open = allowsUndeclaredTools(manifest);
  const catalog = resolveIntegrationToolCatalog({
    integration: manifest,
    ...(open && listed ? { listedTools: listed } : {}),
  });
  const approved = approvedFingerprintsByTool(policy);
  const approvedListed = (listed ?? []).filter(
    (tool) => tool.fingerprint !== undefined && approved.get(tool.name)?.includes(tool.fingerprint),
  );
  const synthetic = syntheticToolNames(manifest);
  const blocked = new Set(policy.blocks);
  return new Set(
    [...catalog.filter((entry) => !approved.has(entry.name)), ...approvedListed]
      .map((entry) => entry.name)
      .filter((name) => !synthetic.has(name) && !blocked.has(name)),
  );
}

/** A failed operation, with the HTTP status of the last exchange its server answered. */
type OperationFailure = (err: unknown, receivedStatus: number | undefined) => unknown;

/** An MCP client over `operation`'s exchanges, each tool call journaled as its caller gets it. */
export async function openMcpClient(
  url: string,
  operation: McpOperation,
): Promise<AppstrateMcpClient> {
  return operation.journaled(
    await createMcpHttpClient(url, { fetch: operation.fetch, signal: operation.signal }),
  );
}

/**
 * The one way a session is opened on a remote server, whoever asks (a catalog listing, a tool
 * call, the editor's identity read): through `connectionId`, or directly when it is `null`, with
 * the proxy's authorization, the egress guard, the journal and the deadline of either path.
 * `version` is the one the proxy authorizes against: the draft for the editor, else the latest
 * published, the one runs freeze.
 */
export async function withMcpSession<T>(
  input: Omit<RemoteToolsInput, "signal"> & {
    connectionId: string | null;
    timeoutMs: number;
    signal: AbortSignal | null;
    version?: ResolvedIntegrationVersion;
    /** `ProxyCallPath.beforeActivation` */
    beforeActivation?: boolean;
  },
  url: string,
  use: (client: AppstrateMcpClient, signal: AbortSignal) => Promise<T>,
  failure: OperationFailure = (err) => err,
): Promise<T> {
  const timeout = AbortSignal.timeout(input.timeoutMs);
  const base = {
    scope: input.scope,
    actor: input.actor,
    integrationId: input.integrationId,
    caller: input.caller,
    deadline: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
  };
  const operation =
    input.connectionId === null
      ? directMcpOperation({
          ...base,
          // The activation check `proxyCall` makes on each exchange: switched off since, nothing is sent.
          beforeExchange: () =>
            input.beforeActivation
              ? assertPlacedInOwnSpace(input.integrationId, {
                  spaceId: input.scope.spaceId,
                  actor: input.actor,
                })
              : assertIntegrationActive(input.integrationId, input.scope.spaceId),
        })
      : proxiedMcpOperation({
          ...base,
          connectionId: input.connectionId,
          reach: input.reach,
          ...(input.version ? { version: input.version } : {}),
          beforeActivation: input.beforeActivation,
        });
  let client: AppstrateMcpClient | undefined;
  try {
    return await operation.guard(
      (async () => {
        client = await openMcpClient(url, operation);
        return use(client, operation.signal);
      })(),
    );
  } catch (err) {
    throw failure(err, operation.receivedStatus());
  } finally {
    // Before the session's close, which is no exchange of the operation.
    operation.settle();
    await client?.close().catch(() => {});
  }
}

function boundedCatalog(tools: SanitisedTool[], truncated: boolean): ReadCatalog {
  const encoder = new TextEncoder();
  let bytes = 0;
  for (const [index, { tool, mirrored }] of tools.entries()) {
    bytes += encoder.encode(JSON.stringify([tool, mirrored])).byteLength;
    // A sanitised descriptor weighs up to ~10 KiB: 500 could be 5 MiB.
    if (bytes > MAX_TOOL_DECLARATIONS_BYTES)
      return { tools: tools.slice(0, index), truncated: true };
  }
  return { tools, truncated };
}

interface ServerTool {
  name: string;
  description?: string;
  title?: string;
  input_schema: AppstrateTool["inputSchema"];
  /** Present when the server declares one. */
  output_schema?: NonNullable<AppstrateTool["outputSchema"]>;
  /** The schema shown is partial: the budget steps applied, in order. Absent when none was. */
  schema_reduced?: ToolDescriptorReduction[];
}

/**
 * The catalog could not be read to prove what `name` calls, `listing_failure` saying why when
 * known. Retryable: a later listing may read it.
 */
export function catalogUnavailable(
  integrationId: string,
  name: string,
  listingFailure: string | undefined,
): ApiError {
  return new ApiError({
    status: 503,
    code: "tool_catalog_unavailable",
    title: "Tool Catalog Unavailable",
    detail:
      `The catalog of ${integrationId}'s MCP server could not be read` +
      (listingFailure ? ` (${listingFailure})` : "") +
      `, and only it can say which of its tools '${name}' names; nothing was sent. ` +
      `The call may be retried once a listing reads the catalog.`,
    ...(listingFailure ? { extensions: { listing_failure: listingFailure } } : {}),
  });
}

export interface RemoteToolCatalog {
  tools: ServerTool[];
  /** The connection the catalog was read through; `null` when read without one. */
  connectionId: string | null;
  listed: boolean;
  /**
   * Unlisted, why when known: the proxy's problem code, `timeout`, or `not_cached` (a cache-only
   * listing found nothing).
   */
  listingFailure?: string;
  /** How many tools were read when the server lists more; `null` when all were. */
  truncatedAt: number | null;
  /** How many listed tools are `pending` ({@link resolveEffectiveToolCatalog}); 0 when unlisted. */
  pendingApproval: number;
  /** The tools the organization approved a definition of that the listing does not offer; none unlisted. */
  withheld: WithheldTool[];
}

/**
 * A tool the organization approved a definition of that a listing withholds, and why: the server lists it
 * at another definition, does not list it at all, or lists more than was read
 * before reaching it.
 */
interface WithheldTool {
  name: string;
  reason: Extract<
    UnavailableToolReason,
    "definition_not_approved" | "not_listed" | "listing_too_large"
  >;
}

/**
 * The refusal of a call naming a {@link WithheldTool}, whichever door it came through: the REST
 * route (`callRemoteTool`) and a listing by name (`call_integration_tool` and `describe` over the
 * MCP server). An observed drift (a definition not approved, a tool no longer listed) is logged
 * with the message and fields of the run loop's line (`tool-source.ts`), so drift reads the same
 * whoever observed it, plus the organization and space; it is written once per refused call,
 * where the loop's is written once per tool and reason. A tool past a truncated listing is not a
 * drift anyone observed: nothing is logged. Never the arguments: they are the caller's, and may
 * carry what the tool is given.
 */
export function withheldToolRefusal(
  input: Pick<RemoteToolsInput, "scope" | "integrationId">,
  tool: WithheldTool,
): ApiError {
  if (tool.reason !== "listing_too_large") {
    logger.warn("integration tool drifted from its announced definition", {
      integrationId: input.integrationId,
      tool: tool.name,
      reason: tool.reason,
      orgId: input.scope.orgId,
      spaceId: input.scope.spaceId,
    });
  }
  return conflict("tool_definition_not_approved", withheldDetail(input.integrationId, tool));
}

/** What happened to a {@link WithheldTool}, and what the reader can do about it, in one sentence. */
function withheldDetail(integrationId: string, { name, reason }: WithheldTool): string {
  switch (reason) {
    case "definition_not_approved":
      return `The definition of tool '${name}' on integration '${integrationId}' is not one the organization approved; review it in the integration's settings.`;
    case "not_listed":
      return `Tool '${name}' holds an approval, but the MCP server of integration '${integrationId}' no longer offers a tool under that name; nothing was sent.`;
    case "listing_too_large":
      return `The tool list of integration '${integrationId}''s MCP server was cut before reaching tool '${name}', so its definition could not be checked against the approved one; nothing was sent.`;
  }
}

function catalogKeyOf(
  input: Pick<RemoteToolsInput, "scope" | "integrationId">,
  manifest: IntegrationManifest,
  { connectionId, url }: Pick<ResolvedRemote, "connectionId" | "url">,
): string {
  return remoteCatalogKey({
    orgId: input.scope.orgId,
    connectionId,
    integrationId: input.integrationId,
    version: manifest.version,
    url,
  });
}

/**
 * The tools the caller's connection offers (without one: an unauthenticated integration's, an
 * optional connection's, or a `serverRead`'s with nothing in reach), from the server's cached
 * `tools/list`, read only after the connection is selected. The `tools/list`
 * runs under its own timeout, so a caller whose `signal` ends first leaves it running for the next
 * one; a server that cannot be listed leaves the declared names, and a refusal
 * ({@link isCatalogRefusal}) is thrown.
 */
export async function listRemoteTools(
  input: RemoteToolsInput & {
    manifest: IntegrationManifest;
    connectionId?: string;
    /** Read the cached `tools/list` only; nothing is sent. */
    cachedOnly?: boolean;
    /** List again whatever is cached: the caller asked for the server's catalog as it is now. */
    fresh?: boolean;
    /** The space's policy on this integration when the caller already read it: read once, not again. */
    policy?: ToolSpacePolicy;
    /** The connection the caller already resolved: used as is, not selected again. */
    resolved?: ResolvedRemote;
    /** `IntegrationRequirement.serverRead` */
    serverRead?: boolean;
    /** `ProxyCallPath.beforeActivation` */
    beforeActivation?: boolean;
    /** The version `manifest` is of, when it is not the latest published (`ProxyCallPath.version`). */
    version?: ResolvedIntegrationVersion;
    /** The `tools/list`'s own timeout, for a listing nobody waits for. */
    timeoutMs?: number;
  },
): Promise<RemoteToolCatalog> {
  const manifest = streamableRemote(input.integrationId, input.manifest);
  const { connectionId, url, access } =
    input.resolved ?? (await resolveRemoteConnection(input, manifest));
  const key = catalogKeyOf(input, manifest, { connectionId, url });
  if (input.fresh) catalogCache.invalidate(key);
  let snapshotFailure: unknown;
  let described = catalogCache.peek(key);
  let listingFailure: string | undefined =
    described === undefined ? (input.cachedOnly ? "not_cached" : "timeout") : undefined;
  if (described === undefined && !input.signal.aborted && !input.cachedOnly) {
    const load = async () => {
      let listed: Awaited<ReturnType<typeof listToolPages>> | undefined;
      const catalog = await withMcpSession(
        { ...input, connectionId, timeoutMs: input.timeoutMs ?? timeouts.listMs, signal: null },
        url,
        async (client, signal) => {
          listed = await listToolPages(client, signal, input.integrationId);
          return boundedCatalog(
            listed.tools.map((tool) => ({
              ...sanitiseToolDescriptor(tool),
              fingerprint: toolDefinitionFingerprint(tool),
              mirrored: headerParameters(tool.inputSchema),
            })),
            listed.truncated,
          );
        },
      );
      // Written once the session is closed, so the snapshot never holds the server's connection
      // open; one that cannot be written must not fail the listing it records.
      if (listed) {
        await recordToolSnapshot({
          orgId: input.scope.orgId,
          packageId: input.integrationId,
          connectionId,
          ...listed,
        }).catch((err: unknown) => {
          logger.warn("credential-proxy: tool snapshot not recorded", {
            integrationId: input.integrationId,
            error: getErrorMessage(err),
          });
          // A refresh exists to write the snapshot: the platform's own failure, not the server's.
          if (input.fresh) {
            snapshotFailure = err;
            throw err;
          }
        });
      }
      return catalog;
    };
    try {
      // Tracked whole: it may outlive the request, and writes its snapshot after its journal row.
      described = await untilAborted(
        catalogCache.get(key, () => trackAudit(load())),
        input.signal,
      );
    } catch (err) {
      if (snapshotFailure !== undefined) {
        throw snapshotFailure;
      } else if (input.signal.aborted && err === input.signal.reason) {
        // The listing runs on for the next one.
      } else if (isCatalogRefusal(err)) {
        throw await withConnectOffers(
          mcpServerFailure(err, { integrationId: input.integrationId, url, access }),
          input,
        );
      } else {
        listingFailure =
          err instanceof ProxyCallError
            ? err.code
            : isRequestTimeout(err) || findCause(err, (e) => e.name === "TimeoutError")
              ? "timeout"
              : undefined;
        logger.warn("credential-proxy: remote tools/list failed", {
          integrationId: input.integrationId,
          connectionId,
          ...(err instanceof ProxyCallError
            ? { code: err.code }
            : { error: untrustedText(getErrorMessage(err)) }),
        });
      }
    }
  }
  const policy = input.policy ?? (await loadToolPolicy(input.scope, input.integrationId, manifest));
  const offered = offeredRemoteToolNames(
    manifest,
    described?.tools.map(({ tool, fingerprint }) => ({ ...tool, fingerprint })),
    policy,
  );
  if (described === undefined) {
    return {
      tools: [...offered].map((name) => ({ name, input_schema: { type: "object" } })),
      connectionId,
      listed: false,
      ...(listingFailure ? { listingFailure } : {}),
      truncatedAt: null,
      pendingApproval: 0,
      withheld: [],
    };
  }
  const judged = resolveEffectiveToolCatalog({
    integration: manifest,
    policy,
    snapshots: [
      {
        tools: described.tools.map(({ tool, fingerprint }) => ({
          name: tool.name,
          fingerprint,
          changed_at: null,
        })),
        truncated: described.truncated,
      },
    ],
  });
  const tools = described.tools.filter(({ tool }) => offered.has(tool.name));
  const shown = new Set(tools.map(({ tool }) => tool.name));
  const listedNames = new Set(described.tools.map(({ tool }) => tool.name));
  const truncated = described.truncated;
  return {
    tools: tools.map(({ tool, reduced }) => ({
      name: tool.name,
      ...(tool.description !== undefined ? { description: tool.description } : {}),
      ...serverTitle(tool),
      input_schema: tool.inputSchema,
      ...(tool.outputSchema !== undefined ? { output_schema: tool.outputSchema } : {}),
      ...(reduced.length > 0 ? { schema_reduced: reduced } : {}),
    })),
    connectionId,
    listed: true,
    truncatedAt: described.truncated ? described.tools.length : null,
    pendingApproval: judged.filter((entry) => entry.status === "pending").length,
    withheld: [...unblockedApprovedToolNames(policy)]
      .filter((name) => !shown.has(name))
      .map((name) => ({
        name,
        reason: listedNames.has(name)
          ? "definition_not_approved"
          : truncated
            ? "listing_too_large"
            : "not_listed",
      })),
  };
}

/** The server's display name for a sanitised tool: `title`, else `annotations.title`, if not blank. */
function serverTitle(tool: AppstrateTool): Pick<ServerTool, "title"> {
  const title = [tool.title, tool.annotations?.title]
    .map((candidate) => candidate?.trim())
    .find(Boolean);
  return title ? { title } : {};
}

/**
 * Whether a failed catalog read is the caller's to see: a refusal of the proxy or of the egress
 * guard, before any exchange or after one (its own 4xx), or the server refusing the connection's
 * credential (an unauthenticated integration's server asking for one). Any other failure is the
 * server's, and leaves the declared names.
 */
function isCatalogRefusal(err: unknown): boolean {
  if (err instanceof ApiError) return true;
  if (err instanceof ProxyCallError) return !err.sent || isProxyRefusal(err.code);
  return isCredentialRejection(err);
}

/**
 * One `tools/call`, its result without reserved `_meta` keys. Activation is checked first; a tool
 * outside the catalog, or a connection not serving it (any connection, for an unauthenticated
 * integration), is refused before any exchange.
 */
export async function callRemoteTool(
  input: RemoteToolsInput & {
    connectionId?: string;
    name: string;
    arguments: Record<string, unknown>;
  },
): Promise<CallToolResult> {
  const manifest = await loadStreamableRemote(input.scope, input.integrationId);
  const policy = await loadToolPolicy(input.scope, input.integrationId, manifest);
  if (policy.blocks.includes(input.name)) {
    throw toolBlockedInSpace(input.integrationId, input.name, policy);
  }
  const open = allowsUndeclaredTools(manifest);
  const offered = offeredRemoteToolNames(
    manifest,
    open ? [{ name: input.name }] : undefined,
    policy,
  );
  // A tool holding an approval is judged on the listing below, declared or not.
  const pinned = unblockedApprovedToolNames(policy).has(input.name);
  if (!offered.has(input.name) && !pinned) {
    throw notFound(`Integration '${input.integrationId}' offers no tool named '${input.name}'`);
  }
  const resolved = await resolveRemoteConnection(input, manifest, input.name);
  const { connectionId, url, access } = resolved;
  if (pinned) {
    // The listing offers it only at a definition the organization approved.
    const catalog = await listRemoteTools({ ...input, manifest, policy, resolved });
    if (!catalog.listed) {
      throw catalogUnavailable(input.integrationId, input.name, catalog.listingFailure);
    }
    // Every approved tool the listing does not offer is withheld, this one included.
    const withheld = catalog.withheld.find((tool) => tool.name === input.name);
    if (withheld) throw withheldToolRefusal(input, withheld);
  }
  // Unread, the call goes without them: a server that requires them refuses it before the tool
  // runs, and the client lists the tools and sends it again.
  const mirrored = catalogCache
    .peek(catalogKeyOf(input, manifest, resolved))
    ?.tools.find(({ tool }) => tool.name === input.name)?.mirrored;
  // Set once the session is open: a failure after it is the `tools/call` exchange's. This client
  // is given no output schema, so the SDK validates no output and raises no -32602 of its own
  // after the call: one caught here is the server's.
  let calling = false;
  const result = await withMcpSession(
    { ...input, connectionId, timeoutMs: timeouts.callMs },
    url,
    (client, signal) => {
      calling = true;
      return client.callTool(
        { name: input.name, arguments: input.arguments },
        { signal, ...(mirrored ? { headerParameters: mirrored } : {}) },
      );
    },
    (err, receivedStatus) =>
      mcpServerFailure(err, {
        integrationId: input.integrationId,
        url,
        access,
        failed: "did not answer the tool call",
        tooLarge: "the tool ran, but its result is too large to relay; ask it for less",
        toolCall: calling,
        signal: input.signal,
        ...(receivedStatus !== undefined ? { receivedStatus } : {}),
      }),
  ).catch(async (err: unknown) => {
    throw await withConnectOffers(err, input);
  });
  return stripReservedResultMeta(result);
}
