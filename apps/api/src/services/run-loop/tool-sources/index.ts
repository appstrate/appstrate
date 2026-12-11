// SPDX-License-Identifier: Apache-2.0

/**
 * The integration tools of a run the platform executes in-process: one tool source per
 * integration spec that is not local (the platform's own run tools, `api_call`, a remote MCP
 * server), hosted as Pi tools by `toolSourceFactories` (`@appstrate/runner-pi`).
 */

import type { IntegrationBootReport, IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { getErrorMessage } from "@appstrate/core/errors";
import {
  CONNECTION_PARAM,
  declaresConnectionParam,
  readToolIntegration,
} from "@appstrate/mcp-transport";
import { mcpNamespaceSlot } from "@appstrate/afps-shared/mcp-naming";
import { runCallGate } from "@appstrate/runner-pi/large-result";
import {
  toolSourceFactories,
  type ExtensionFactory,
  type RuntimeEventEmitter,
  type ToolDefinitionVerdict,
  type ToolSource,
  type ToolSourceDefinition,
  type ToolSourceHostOptions,
} from "@appstrate/runner-pi";
import { logger } from "../../../lib/logger.ts";
import type { IntegrationManifest } from "@appstrate/core/integration";
import {
  loadToolSpacePolicy,
  resolveEffectiveToolCatalog,
  type ToolSpacePolicy,
} from "../../integration-tool-catalog.ts";
import { readToolSnapshots } from "../../integration-tool-snapshot-reads.ts";
import { recordRunObservedTools } from "../../run-observed-tools.ts";
import {
  readIntegrationManifestForRun,
  type ResolvedIntegrationVersion,
} from "../../integration-service.ts";
import { listRuntimeBoundSystemIntegrationIds } from "../../system-packages.ts";
import { apiToolSource, type ApiCallRun } from "./api-source.ts";
import { platformToolSource } from "./platform-source.ts";
import { remoteMcpToolSource, type RemoteMcpToolSource } from "./remote-mcp-source.ts";
import type { SpecExposure } from "./exposure.ts";

/** The run the tool sources serve. */
export interface RunToolHost extends ApiCallRun {
  packageId: string;
  userId: string | null;
  endUserId: string | null;
  runOrigin: "platform" | "remote";
  resolvedIntegrationVersions: Record<string, ResolvedIntegrationVersion> | null;
}

export interface OpenRunToolSourcesInput {
  host: RunToolHost;
  /** The run's spawn specs; a local one is not served in-process and is refused. */
  specs: readonly IntegrationSpawnSpec[];
  /** Integrations the agent declares `required`: their failure to start stops the run. */
  requiredIntegrationIds: ReadonlySet<string>;
  /** The run's own: aborting it ends every call and the remote sessions. */
  signal: AbortSignal;
  emit: RuntimeEventEmitter;
  /** Bounds a remote server's connection and first listing, and a call's wait for its source. */
  connectDeadlineMs: number;
  finishResult: ToolSourceHostOptions["finishResult"];
  /** A required integration failed to start: the caller stops the run with a dedicated error. */
  onRequiredFailure: (integrationId: string, error: unknown) => void;
  /**
   * The run's outbound proxy (`plan.proxyUrl`). Its `api_call`s leave through it, as the sidecar's
   * do; a remote MCP server is reached directly, as from the sidecar. May carry `user:password@`.
   */
  proxyUrl?: string | null;
}

export interface RunToolSources {
  factories: ExtensionFactory[];
  /** The tool names announced to the model, fixed for the run. */
  toolNames: ReadonlySet<string>;
  bootReport: IntegrationBootReport;
  /** Closes the remote sessions. Idempotent. */
  close(): Promise<void>;
}

type HostedSource = ToolSource & { exposure: SpecExposure | (() => SpecExposure | null) };

/**
 * Opens the tool sources of `input.specs`. Returns once every source has announced its tools: a
 * remote server with no stored listing is listed first, so the session waits for it before the
 * first turn; the others start in the background and their calls wait for them.
 */
export async function openRunToolSources(input: OpenRunToolSourcesInput): Promise<RunToolSources> {
  const local = input.specs.find((spec) => spec.sourceKind === "local");
  if (local) {
    throw new Error(`Integration '${local.integrationId}' is local: it is not served in-process`);
  }
  const remotes: RemoteMcpToolSource[] = [];
  try {
    return await openSources(input, remotes);
  } catch (err) {
    // Whatever failed partway, no remote session outlives the open.
    await Promise.allSettled(remotes.map((remote) => remote.close()));
    throw err;
  }
}

/** One spec's sources, and its failure to start when it had one. */
interface OpenedSpec {
  hosted: Array<{ spec: IntegrationSpawnSpec; source: HostedSource }>;
  failed?: { error: unknown };
}

async function openSources(
  input: OpenRunToolSourcesInput,
  remotes: RemoteMcpToolSource[],
): Promise<RunToolSources> {
  const { host } = input;
  // One ceiling for the run, whichever integration a call goes through.
  const inFlight = runCallGate();
  const proxyUrl = input.proxyUrl ?? null;
  const openSpec = async (spec: IntegrationSpawnSpec): Promise<OpenedSpec> => {
    const required = input.requiredIntegrationIds.has(spec.integrationId);
    const common = { spec, required, signal: input.signal };
    const opened: OpenedSpec = { hosted: [] };
    if (spec.apiCalls?.length) {
      opened.hosted.push({
        spec,
        source: apiToolSource({ ...common, run: host, inFlight, proxyUrl }),
      });
    }
    const server = spec.manifest.server;
    if (spec.sourceKind !== "remote") return opened;
    if (server?.platformEndpoint) {
      const source = platformToolSource({ ...common, run: host });
      opened.hosted.push({ spec, source });
      // The selected tools the platform's own server cannot expose, as the sidecar reports them.
      await recordRunObservedTools({
        run: { id: host.id, orgId: host.orgId, runOrigin: host.runOrigin },
        integrationId: spec.integrationId,
        connectionId: spec.connection?.id ?? null,
        unavailable: source.exposure.unavailable,
      });
      return opened;
    }
    const [snapshot] = await readToolSnapshots({
      orgId: host.orgId,
      packageId: spec.integrationId,
      connectionIds: [spec.connection?.id ?? null],
    });
    const source = remoteMcpToolSource({
      ...common,
      run: host,
      connectDeadlineMs: input.connectDeadlineMs,
      snapshot: snapshot ?? null,
    });
    remotes.push(source);
    if (source.announcedFromSnapshot !== null) {
      opened.hosted.push({ spec, source });
      return opened;
    }
    try {
      const announced = await source.ready;
      opened.hosted.push({ spec, source: { ...source, announced } });
    } catch (error) {
      opened.failed = { error };
    }
    return opened;
  };

  // Each spec under the namespace the sidecar's host gives it, allocated in the plan's order (its
  // registration order): its other connections and its `api_call` share it, a colliding id
  // takes `_2`.
  const held = new Map<string, string>();
  for (const spec of input.specs) held.set(spec.namespace, mcpNamespaceSlot(spec.namespace, held));
  const specs = input.specs.map((spec) => ({ ...spec, namespace: held.get(spec.namespace)! }));
  // Every spec at once: servers listed first connect concurrently, not one deadline after another.
  const settled = await Promise.allSettled(specs.map(openSpec));
  const rejected = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (rejected) throw rejected.reason;
  const failed: IntegrationBootReport["failed"] = [];
  const hosted: Array<{ spec: IntegrationSpawnSpec; source: HostedSource }> = [];
  settled.forEach((result, index) => {
    const spec = specs[index]!;
    const opened = (result as PromiseFulfilledResult<OpenedSpec>).value;
    hosted.push(...opened.hosted);
    if (opened.failed) {
      failed.push(failure(spec, opened.failed.error));
      if (input.requiredIntegrationIds.has(spec.integrationId)) {
        input.onRequiredFailure(spec.integrationId, opened.failed.error);
      }
    }
  });

  dropConnectionParamConflicts(hosted, (spec, error) => {
    failed.push(failure(spec, error));
    if (input.requiredIntegrationIds.has(spec.integrationId)) {
      input.onRequiredFailure(spec.integrationId, error);
    }
  });

  const verdicts = new Map<
    string,
    (definition: ToolSourceDefinition) => Promise<ToolDefinitionVerdict>
  >();
  const factories = toolSourceFactories(
    hosted.map((h) => h.source),
    {
      runId: host.id,
      emit: input.emit,
      readinessDeadlineMs: input.connectDeadlineMs,
      verdict: (source, definition) => {
        let judge = verdicts.get(source.integrationId);
        if (!judge) {
          judge = catalogVerdict(host, source.integrationId);
          verdicts.set(source.integrationId, judge);
        }
        return judge(definition);
      },
      finishResult: input.finishResult,
      onRequiredFailure: (source, error) => input.onRequiredFailure(source.integrationId, error),
      log: { warn: (message, data) => logger.warn(message, { runId: host.id, ...data }) },
    },
  );

  const toolNames = new Set(
    hosted.flatMap((h) => h.source.announced.map((d) => d.descriptor.name)),
  );
  const spawned = hosted.map(({ spec, source }) => {
    const exposure = typeof source.exposure === "function" ? source.exposure() : source.exposure;
    return {
      integrationId: spec.integrationId,
      namespace: spec.namespace,
      ...(spec.connection ? { connectionLabel: spec.connection.label } : {}),
      toolCount: source.announced.length,
      ...(exposure && exposure.unavailable.length > 0
        ? { unavailableTools: exposure.unavailable }
        : {}),
    };
  });
  let closed: Promise<void> | undefined;
  return {
    factories,
    toolNames,
    bootReport: {
      ok: failed.length === 0,
      declaredConnections: input.specs.length,
      adapter: "none",
      spawned,
      failed,
      breadcrumbs: [],
    },
    close: () => (closed ??= Promise.all(remotes.map((r) => r.close())).then(() => {})),
  };
}

/**
 * An integration bound to several connections exposes each tool once with a `connection`
 * selector, so none of its tools may declare `connection` itself: as the sidecar's host does, the
 * first connection keeps its tools and every other one fails (`connection_param_conflict`).
 */
function dropConnectionParamConflicts(
  hosted: Array<{ spec: IntegrationSpawnSpec; source: HostedSource }>,
  fail: (spec: IntegrationSpawnSpec, error: Error) => void,
): void {
  for (const integrationId of new Set(hosted.map((h) => h.spec.integrationId))) {
    const bound = hosted.filter((h) => h.spec.integrationId === integrationId && h.spec.connection);
    const first = bound[0]?.spec.connection!.label;
    if (!bound.some((h) => h.spec.connection!.label !== first)) continue;
    // A snapshot's definitions are not the server's: its real listing is judged per call.
    const conflicting = bound
      .filter(
        (h) => !("announcedFromSnapshot" in h.source) || h.source.announcedFromSnapshot === null,
      )
      .flatMap((h) => h.source.announced)
      .find((definition) => declaresConnectionParam(definition.descriptor));
    if (!conflicting) continue;
    const error = new Error(
      `connection_param_conflict — tool ${JSON.stringify(conflicting.descriptor.name)} already ` +
        `declares a "${CONNECTION_PARAM}" property, so the per-connection selector cannot be injected`,
    );
    const dropped = new Set(bound.filter((h) => h.spec.connection!.label !== first));
    for (const spec of new Set([...dropped].map((h) => h.spec))) fail(spec, error);
    hosted.splice(0, hosted.length, ...hosted.filter((h) => !dropped.has(h)));
  }
}

function failure(
  spec: IntegrationSpawnSpec,
  err: unknown,
): IntegrationBootReport["failed"][number] {
  return {
    integrationId: spec.integrationId,
    ...(spec.connection ? { connectionLabel: spec.connection.label } : {}),
    error: getErrorMessage(err),
  };
}

/**
 * The space's catalog verdict on a definition the server now lists (`resolveEffectiveToolCatalog`,
 * the review surface's own): available runs, pending or blocked does not. The platform's own
 * integrations count as approved. The policy is read once per integration and run.
 */
function catalogVerdict(
  host: Pick<RunToolHost, "orgId" | "spaceId" | "resolvedIntegrationVersions">,
  integrationId: string,
): (definition: ToolSourceDefinition) => Promise<ToolDefinitionVerdict> {
  if (listRuntimeBoundSystemIntegrationIds().includes(integrationId)) {
    return async () => "approved";
  }
  let loaded:
    Promise<{ manifest: IntegrationManifest; policy: ToolSpacePolicy } | null> | undefined;
  // Read once per run; a failed read is not kept, so the next call asks again.
  const context = () =>
    (loaded ??= (async () => {
      const read = await readIntegrationManifestForRun(
        integrationId,
        host.resolvedIntegrationVersions?.[integrationId] ?? null,
      );
      if (!read.ok) return null;
      const policy = await loadToolSpacePolicy(
        { orgId: host.orgId, spaceId: host.spaceId },
        integrationId,
        read.manifest,
      );
      return { manifest: read.manifest, policy };
    })().catch((err: unknown) => {
      loaded = undefined;
      throw err;
    }));
  return async (definition) => {
    const judged = await context();
    const name = readToolIntegration(definition.descriptor)?.tool;
    if (!judged || !name) return "pending";
    const entry = resolveEffectiveToolCatalog({
      integration: judged.manifest,
      policy: judged.policy,
      snapshots: [
        {
          tools: [{ name, fingerprint: definition.fingerprint, changed_at: null }],
          truncated: false,
        },
      ],
    }).find((e) => e.name === name);
    return entry?.status === "available" ? "approved" : "pending";
  };
}
