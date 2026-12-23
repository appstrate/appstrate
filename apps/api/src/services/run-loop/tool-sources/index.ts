// SPDX-License-Identifier: Apache-2.0

/**
 * The integration tools of a run the platform executes in-process: one tool source per
 * integration spec (the platform's own run tools, `api_call`, a remote MCP server, a local server
 * in the run's sandbox), hosted as Pi tools by `toolSourceFactories` (`@appstrate/runner-pi`).
 */

import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { getErrorMessage } from "@appstrate/core/errors";
import { transcriptEntryEvent } from "@appstrate/afps-runtime/events";
import { warningStep } from "../../state/transcript.ts";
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
  type RequiredSourceFailure,
  type RuntimeEventEmitter,
  type ToolDefinitionVerdict,
  type ToolSource,
  type ToolSourceDefinition,
  type ToolSourceHostOptions,
  type WorkspacePort,
} from "@appstrate/runner-pi";
import { logger } from "../../../lib/logger.ts";
import type { IntegrationManifest } from "@appstrate/core/integration";
import {
  loadToolPolicy,
  resolveEffectiveToolCatalog,
  type ToolSpacePolicy,
} from "../../integration-tool-catalog.ts";
import type { ServedWithoutConnection } from "../../integration-connection-resolver.ts";
import { readToolSnapshots } from "../../integration-tool-snapshot-reads.ts";
import { recordRunObservedTools } from "../../run-observed-tools.ts";
import {
  readIntegrationManifestForRun,
  type ResolvedIntegrationVersion,
} from "../../integration-service.ts";
import { listRuntimeBoundSystemIntegrationIds } from "../../system-packages.ts";
import { apiToolSource, runCookieJar, type ApiCallRun } from "./api-source.ts";
import { platformToolSource } from "./platform-source.ts";
import { remoteMcpToolSource, type RemoteMcpToolSource } from "./remote-mcp-source.ts";
import { localToolSource } from "./local-source.ts";
import { nativeUpstreamSpec, noToolExposedError, type StartRefusal } from "./exposure.ts";
import { presentedSource, readIntegrationIdentities } from "./presentation.ts";
import type { SandboxSession } from "../sandbox-session.ts";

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
  /** The run's spawn specs. */
  specs: readonly IntegrationSpawnSpec[];
  /** Integrations the agent declares `required`: their failure to start stops the run. */
  requiredIntegrationIds: ReadonlySet<string>;
  /** The run's own: aborting it ends every call and the remote sessions. */
  signal: AbortSignal;
  /** Receives the `integration_unavailable` warning of an optional integration that did not start. */
  emit: RuntimeEventEmitter;
  /** Bounds a remote server's connection and first listing, and a call's wait for its source. */
  connectDeadlineMs: number;
  finishResult: ToolSourceHostOptions["finishResult"];
  /** A required integration failed to start: the caller stops the run with a dedicated error. */
  onRequiredFailure: (integrationId: string, error: unknown) => void;
  /**
   * Starts the run's sandbox for its local specs, under the namespaces allocated here; called
   * once, and only when the run has a local spec. Absent: a local spec is refused.
   */
  startSandbox?: (specs: readonly IntegrationSpawnSpec[]) => Promise<SandboxSession>;
  /** Bounds the wait for the sandbox to report a local integration started. */
  sandboxReadinessMs?: number;
  /** The run's workspace in its sandbox: `api_call`'s file arguments go through it. */
  workspace?: WorkspacePort | null;
  /** The integrations the run serves without a credential (`plan.servedWithoutConnection`). */
  servedWithoutConnection?: readonly ServedWithoutConnection[];
}

export interface RunToolSources {
  factories: ExtensionFactory[];
  /** The tool names announced to the model, fixed for the run. */
  toolNames: ReadonlySet<string>;
  /** The definitions announced to the model, by the integration serving each. */
  announced: ReadonlyArray<{ integrationId: string; definition: ToolSourceDefinition }>;
  /**
   * The one promise every tool of the loop and the run's close wait on: it resolves once every
   * required source has settled, `null` when all became ready, else the first (in source order)
   * that failed, with its own error. Needs no timer: a source's `ready` ends by
   * itself, a local one at its readiness deadline (`SandboxNotReadyError`) or when its sandbox
   * fails to open, a remote one at its connect deadline, the others being ready already; the run's
   * own timeout aborts what is left. Never rejects.
   */
  readonly required: Promise<RequiredSourceFailure | null>;
  /** Closes the remote sessions and releases the run's cookie jars. Idempotent. */
  close(): Promise<void>;
}

/**
 * Opens the tool sources of `input.specs`. Returns once every source has announced its tools: a
 * remote server with no stored listing is listed first, so the session waits for it before the
 * first turn; the others start in the background and their calls wait for them.
 */
export async function openRunToolSources(input: OpenRunToolSourcesInput): Promise<RunToolSources> {
  const local = input.specs.find((spec) => spec.sourceKind === "local");
  if (local && !input.startSandbox) {
    throw new Error(`Integration '${local.integrationId}' is local and the run has no sandbox`);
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
  hosted: Array<{ spec: IntegrationSpawnSpec; source: ToolSource }>;
  failed?: { error: unknown };
}

async function openSources(
  input: OpenRunToolSourcesInput,
  remotes: RemoteMcpToolSource[],
): Promise<RunToolSources> {
  const { host } = input;
  // One ceiling for the run, whichever integration a call goes through.
  const inFlight = runCallGate();
  const cookies = runCookieJar();
  let sandbox: Promise<SandboxSession> | undefined;
  const apiSources = new WeakSet<ToolSource>();
  const servedByApiCall = new Set(
    input.specs.filter((spec) => spec.apiCalls?.length).map((spec) => spec.integrationId),
  );
  /**
   * The one verdict on an integration, whatever its source: it fails to start when the run gets
   * nothing callable from it, its `api_call`s counted. Selected tools that are all unavailable
   * (blocked, not approved, not listed) degrade the run instead, which records each of them.
   */
  const refuseStartOf =
    (spec: IntegrationSpawnSpec): StartRefusal =>
    ({ definitions, unavailable }) =>
      definitions.length > 0 || unavailable.length > 0 || servedByApiCall.has(spec.integrationId)
        ? null
        : noToolExposedError(spec);
  const openSpec = async (spec: IntegrationSpawnSpec): Promise<OpenedSpec> => {
    const required = input.requiredIntegrationIds.has(spec.integrationId);
    const common = { spec, required, signal: input.signal };
    const refuseStart = refuseStartOf(spec);
    /** The spec its own server's tools are exposed by: its `api_call` names stay the platform's. */
    const native = { ...common, spec: nativeUpstreamSpec(spec), refuseStart };
    const opened: OpenedSpec = { hosted: [] };
    if (spec.apiCalls?.length) {
      const source = apiToolSource({
        ...common,
        run: host,
        inFlight,
        cookies,
        workspace: input.workspace ?? null,
      });
      apiSources.add(source);
      opened.hosted.push({ spec, source });
    }
    if (spec.sourceKind === "local" && sandbox) {
      const [snapshot] = await readToolSnapshots({
        orgId: host.orgId,
        packageId: spec.integrationId,
        connectionIds: [spec.connection?.id ?? null],
      });
      const source = localToolSource({
        ...native,
        run: { id: host.id, orgId: host.orgId, runOrigin: host.runOrigin },
        session: sandbox,
        snapshot: snapshot ?? null,
        readinessDeadlineMs: input.sandboxReadinessMs ?? input.connectDeadlineMs,
        onLost: (error) => input.onRequiredFailure(spec.integrationId, error),
      });
      if (source.announcedBeforeStart !== null) {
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
    }
    const server = spec.manifest.server;
    if (spec.sourceKind !== "remote") {
      // Under `"*"`, a missing `api_call` is one the manifest hides: the launch starts nothing for
      // one the space blocks.
      const error = spec.toolAllowlist && refuseStart({ definitions: [], unavailable: [] });
      return error ? { ...opened, failed: { error } } : opened;
    }
    if (server?.platformEndpoint) {
      const source = platformToolSource({ ...common, run: host });
      // The selected tools the platform's own server cannot expose.
      await recordRunObservedTools({
        run: { id: host.id, orgId: host.orgId, runOrigin: host.runOrigin },
        integrationId: spec.integrationId,
        connectionId: spec.connection?.id ?? null,
        unavailable: source.exposure.unavailable,
      });
      const error = refuseStart(source.exposure);
      if (error) opened.failed = { error };
      else opened.hosted.push({ spec, source });
      return opened;
    }
    const [snapshot] = await readToolSnapshots({
      orgId: host.orgId,
      packageId: spec.integrationId,
      connectionIds: [spec.connection?.id ?? null],
    });
    const served = spec.connection
      ? undefined
      : input.servedWithoutConnection?.find((entry) => entry.integrationId === spec.integrationId);
    const source = remoteMcpToolSource({
      ...native,
      run: host,
      connectDeadlineMs: input.connectDeadlineMs,
      snapshot: snapshot ?? null,
      ...(served ? { servedWithoutConnection: served } : {}),
    });
    remotes.push(source);
    if (source.announcedBeforeStart !== null) {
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

  // Each spec under its namespace, allocated in the plan's order (its
  // registration order): its other connections and its `api_call` share it, a colliding id
  // takes `_2`.
  const held = new Map<string, string>();
  for (const spec of input.specs) held.set(spec.namespace, mcpNamespaceSlot(spec.namespace, held));
  const specs = input.specs.map((spec) => ({ ...spec, namespace: held.get(spec.namespace)! }));
  // The sandbox starts now, beside the rest: a source with a stored listing does not wait for it.
  const locals = specs.filter((spec) => spec.sourceKind === "local");
  if (locals.length > 0 && input.startSandbox) {
    sandbox = input.startSandbox(locals.map(nativeUpstreamSpec));
    // Observed by every local source; this keeps a failed start from being reported as unhandled.
    sandbox.catch(() => {});
  }
  // Every spec at once: servers listed first connect concurrently, not one deadline after another.
  const [settled, identities] = await Promise.all([
    Promise.allSettled(specs.map(openSpec)),
    readIntegrationIdentities(
      specs.map((spec) => spec.integrationId),
      host.resolvedIntegrationVersions,
    ),
  ]);
  const rejected = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (rejected) throw rejected.reason;
  // An optional integration that fails to start leaves the run going: its calls answer a tool
  // error, and the run's log says it did not start.
  const warn = (integrationId: string, error: unknown) => {
    if (input.signal.aborted) return;
    void Promise.resolve(
      input.emit(
        transcriptEntryEvent(
          host.id,
          warningStep(
            "integration_unavailable",
            `Integration '${integrationId}' did not start: ${getErrorMessage(error)}`,
            { integration_id: integrationId },
          ),
        ),
      ),
    ).catch(() => {});
  };
  /** A spec that did not start: a required one stops the run, another is warned of. */
  const failedToStart = (spec: IntegrationSpawnSpec, error: unknown) => {
    if (input.requiredIntegrationIds.has(spec.integrationId)) {
      input.onRequiredFailure(spec.integrationId, error);
    } else {
      warn(spec.integrationId, error);
    }
  };
  const hosted: Array<{ spec: IntegrationSpawnSpec; source: ToolSource }> = [];
  settled.forEach((result, index) => {
    const spec = specs[index]!;
    const opened = (result as PromiseFulfilledResult<OpenedSpec>).value;
    for (const entry of opened.hosted) {
      const kind = apiSources.has(entry.source) ? "api_call" : "remote_tool";
      hosted.push({
        spec: entry.spec,
        source: presentedSource(entry.source, kind, identities.get(entry.spec.integrationId)),
      });
    }
    if (opened.failed) failedToStart(spec, opened.failed.error);
  });

  dropConnectionParamConflicts(hosted, failedToStart);

  for (const { source } of hosted) {
    if (!source.required) source.ready.catch((error: unknown) => warn(source.integrationId, error));
  }

  const verdicts = new Map<
    string,
    (definition: ToolSourceDefinition) => Promise<ToolDefinitionVerdict>
  >();
  const { factories, required } = toolSourceFactories(
    hosted.map((h) => h.source),
    {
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
      signal: input.signal,
    },
  );

  const toolNames = new Set(
    hosted.flatMap((h) => h.source.announced.map((d) => d.descriptor.name)),
  );
  let closed: Promise<void> | undefined;
  return {
    factories,
    toolNames,
    announced: hosted.flatMap(({ source }) =>
      source.announced.map((definition) => ({ integrationId: source.integrationId, definition })),
    ),
    required,
    close: () =>
      (closed ??= Promise.all(remotes.map((r) => r.close())).then(() => cookies.clear())),
  };
}

/**
 * An integration bound to several connections exposes each tool once with a `connection`
 * selector, so none of its tools may declare `connection` itself: the first connection keeps its
 * tools and every other one fails (`connection_param_conflict`).
 */
function dropConnectionParamConflicts(
  hosted: Array<{ spec: IntegrationSpawnSpec; source: ToolSource }>,
  fail: (spec: IntegrationSpawnSpec, error: Error) => void,
): void {
  for (const integrationId of new Set(hosted.map((h) => h.spec.integrationId))) {
    const bound = hosted.filter((h) => h.spec.integrationId === integrationId && h.spec.connection);
    const first = bound[0]?.spec.connection!.label;
    if (!bound.some((h) => h.spec.connection!.label !== first)) continue;
    // Definitions announced before the source starts are not the server's: its real listing is
    // judged per call.
    const conflicting = bound
      .filter(
        (h) => !("announcedBeforeStart" in h.source) || h.source.announcedBeforeStart === null,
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
      const policy = await loadToolPolicy(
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
