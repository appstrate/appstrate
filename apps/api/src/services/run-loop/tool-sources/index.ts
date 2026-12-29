// SPDX-License-Identifier: Apache-2.0

/**
 * The integration tools of a run the platform executes in-process: one tool source per
 * integration spec (the platform's own run tools, `api_call`, a remote MCP server, a local server
 * in the run's sandbox), hosted as Pi tools by `toolSourceFactories` (`@appstrate/runner-pi`).
 */

import type { IntegrationSpawnSpec, UnavailableToolReason } from "@appstrate/core/sidecar-types";
import { getErrorMessage } from "@appstrate/core/errors";
import type { AppstrateManual } from "@appstrate/afps-runtime/bundle";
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
import { bounded } from "../../../lib/bounded.ts";
import { writeFailure } from "../../../lib/db-helpers.ts";
import { logger } from "../../../lib/logger.ts";
import type { IntegrationManifest } from "@appstrate/core/integration";
import { ASK_USER_TOOL_NAME } from "@appstrate/core/question";
import type { RunPlatformCeiling } from "@appstrate/db/schema";
import {
  loadToolPolicy,
  resolveEffectiveToolCatalog,
  type ToolSpacePolicy,
} from "../../integration-tool-catalog.ts";
import type { ServedWithoutConnection } from "../../integration-connection-resolver.ts";
import { latestVersionSince, readToolSnapshots } from "../../integration-tool-snapshot-reads.ts";
import { recordRunObservedTools } from "../../run-observed-tools.ts";
import { holdsAskUser } from "../../run-question.ts";
import { runGoesWithout } from "../../run-tools-mcp.ts";
import { specTools } from "../../run-tree.ts";
import {
  readIntegrationManifestForRun,
  type ResolvedIntegrationVersion,
} from "../../integration-service.ts";
import { listRuntimeBoundSystemIntegrationIds } from "../../system-packages.ts";
import { apiToolSource, runCookieJar, type ApiCallRun } from "./api-source.ts";
import {
  appstrateToolSource,
  appstrateToolsOf,
  openRunConnection,
  type AppstrateConnection,
  type AppstrateToolSource,
} from "./appstrate-source.ts";
import { platformToolSource } from "./platform-source.ts";
import { remoteMcpToolSource } from "./remote-mcp-source.ts";
import { localToolSource } from "./local-source.ts";
import {
  nativeUpstreamSpec,
  noToolExposedError,
  type ListedToolSource,
  type StartRefusal,
} from "./exposure.ts";
import { presentedSource, readIntegrationIdentities } from "./presentation.ts";
import type { SandboxSession } from "../sandbox-session.ts";

/** A required integration that did not start: the loop stops, naming it. */
export class RequiredIntegrationUnavailableError extends Error {
  constructor(
    readonly integrationId: string,
    cause: unknown,
  ) {
    super(`Required integration '${integrationId}' failed to start: ${writeFailure(cause)}`);
    this.name = "RequiredIntegrationUnavailableError";
  }
}

/** The run the tool sources serve. */
export interface RunToolHost extends ApiCallRun {
  packageId: string;
  userId: string | null;
  endUserId: string | null;
  /** `RunSinkContext.ofAssistant`. */
  ofAssistant: boolean;
  /** The conversation the run answers a message of: it goes without some platform tools. */
  messageSessionId: string | null;
  runOrigin: "platform" | "remote";
  resolvedIntegrationVersions: Record<string, ResolvedIntegrationVersion> | null;
  /** What the run's Appstrate tools act under; `null`: it has none. */
  platformCeiling: RunPlatformCeiling | null;
}

export interface OpenRunToolSourcesInput {
  host: RunToolHost;
  /** The run's spawn specs. */
  specs: readonly IntegrationSpawnSpec[];
  /** Integrations the agent declares `required`: their failure to start stops the run. */
  requiredIntegrationIds: ReadonlySet<string>;
  /** The run's own: aborting it ends every call and the remote sessions. */
  signal: AbortSignal;
  /** Receives the warning of an optional integration, or of the Appstrate tools, that did not start. */
  emit: RuntimeEventEmitter;
  /** Bounds a remote server's connection and first listing, and a call's wait for its source. */
  connectDeadlineMs: number;
  finishResult: ToolSourceHostOptions["finishResult"];
  /** The same, of the Appstrate tools' results. */
  finishAppstrateResult: ToolSourceHostOptions["finishResult"];
  /**
   * The conversation's own access to the Appstrate tools, for its message; the caller closes it.
   * Absent: the run's is opened here, and one that cannot be leaves the run without them.
   */
  appstrate?: AppstrateConnection;
  /** A required integration failed to start: the caller stops the run with a dedicated error. */
  onRequiredFailure: (integrationId: string, error: unknown) => void;
  /**
   * Starts the run's sandbox for its local specs, under the namespaces allocated here; called
   * once, and only when the run has a local spec (in a message, one it needs). Absent: a local
   * spec is refused.
   */
  startSandbox?: (specs: readonly IntegrationSpawnSpec[]) => Promise<SandboxSession>;
  /** Bounds the wait for the sandbox to report a local integration started. */
  sandboxReadinessMs?: number;
  /** The run's workspace in its sandbox: `api_call`'s file arguments go through it. */
  workspace?: WorkspacePort | null;
  /** The integrations the run serves without a credential (`plan.servedWithoutConnection`). */
  servedWithoutConnection?: readonly ServedWithoutConnection[];
  /**
   * The run answers a chat message, whose first word a person waits for: a source whose tools are
   * unknown holds it `firstWaitMs` at most and goes on starting past that, a listing it ends kept
   * for the next message; the sandbox waits for the first call to a tool of it, unless one of its
   * integrations is required or unknown; `api_call` hands a file it reads to the model.
   */
  message?: { firstWaitMs: number };
}

export interface RunToolSources {
  factories: ExtensionFactory[];
  /** The tool names announced to the model, fixed for the run. */
  toolNames: ReadonlySet<string>;
  /** The definitions announced to the model, by the integration serving each. */
  announced: ReadonlyArray<{ integrationId: string; definition: ToolSourceDefinition }>;
  /**
   * One entry per spec whose server's tools are not announced: it failed to start, or was still
   * starting at the end of a message's wait (`error: null`). An integration has one per account,
   * and may have other tools in `announced`: its `api_call`, another account's.
   */
  absent: ReadonlyArray<{ integrationId: string; error: unknown }>;
  /** Why the listings announced from leave out tools the specs select. */
  unavailable: ReadonlyArray<{ integrationId: string; reason: UnavailableToolReason }>;
  /** What the system prompt says of the Appstrate tools; absent when the run has none. */
  appstrateManual?: AppstrateManual;
  /**
   * The one promise every tool of the loop and the run's close wait on: it resolves once every
   * required source has settled, `null` when all became ready, else the first (in source order)
   * that failed, with its own error. Needs no timer: a source's `ready` ends by
   * itself, a local one at its readiness deadline (`SandboxNotReadyError`) or when its sandbox
   * fails to open, a remote one at its connect deadline, the others being ready already; the run's
   * own timeout aborts what is left. Never rejects.
   */
  readonly required: Promise<RequiredSourceFailure | null>;
  /** Closes the sessions and releases the run's cookie jars. Idempotent. */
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
  const sessions: Array<{ close(): Promise<void> }> = [];
  try {
    return await openSources(input, sessions);
  } catch (err) {
    // Whatever failed partway, no session outlives the open.
    await Promise.allSettled(sessions.map((session) => session.close()));
    throw err;
  }
}

/** The message of the `appstrate_tools_unavailable` warning. */
const APPSTRATE_TOOLS_UNAVAILABLE =
  "This agent's Appstrate tools could not be opened, so this run goes on without them. Launch it " +
  "again; if it happens again, ask an administrator to check that this instance's MCP server is on.";

/** One spec's sources, and its failure to start when it had one. */
interface OpenedSpec {
  hosted: Array<{ spec: IntegrationSpawnSpec; source: ToolSource }>;
  failed?: { error: unknown };
  unavailable?: ListedToolSource["unavailable"];
  /** Its tools were still unknown at the end of a message's wait. */
  late?: true;
}

async function openSources(
  input: OpenRunToolSourcesInput,
  sessions: Array<{ close(): Promise<void> }>,
): Promise<RunToolSources> {
  const { host } = input;
  // One ceiling for the run, whichever integration a call goes through.
  const inFlight = runCallGate();
  const cookies = runCookieJar();
  const sandbox = Promise.withResolvers<SandboxSession>();
  // Observed by every local source; this keeps a failed start from being reported as unhandled.
  sandbox.promise.catch(() => {});
  let sandboxStarted = false;
  /** The one sandbox of every local integration, whichever asks for it first. */
  const startSandbox = () => {
    if (sandboxStarted || !input.startSandbox) return;
    sandboxStarted = true;
    input.startSandbox(locals.map(nativeUpstreamSpec)).then(sandbox.resolve, sandbox.reject);
  };
  const apiSources = new WeakSet<ToolSource>();
  let appstrate: { source: ToolSource; manual: RunToolSources["appstrateManual"] } | undefined;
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
  const warn = (code: string, message: string, data?: Record<string, unknown>) => {
    if (input.signal.aborted) return;
    void Promise.resolve(
      input.emit(transcriptEntryEvent(host.id, warningStep(code, message, data))),
    ).catch(() => {});
  };
  // An optional integration that fails to start leaves the run going: its calls answer a tool
  // error, and the run's log says it did not start.
  const warnNotStarted = (integrationId: string, error: unknown) =>
    warn(
      "integration_unavailable",
      `Integration '${integrationId}' did not start: ${writeFailure(error)}`,
      { integration_id: integrationId },
    );
  /** Opens the Appstrate tools `spec` selects; says which of them this run goes without. */
  const openAppstrateTools = async (
    spec: IntegrationSpawnSpec,
    asksQuestions: boolean,
  ): Promise<Pick<AppstrateToolSource, "unavailable">> => {
    const { platformCeiling: ceiling, userId } = host;
    if (ceiling && userId) {
      try {
        let connection = input.appstrate;
        if (!connection) {
          connection = await openRunConnection({
            run: { id: host.id, orgId: host.orgId, spaceId: host.spaceId, userId },
            asksQuestions,
            ceiling,
            signal: input.signal,
            connectDeadlineMs: input.connectDeadlineMs,
          });
          sessions.push(connection);
        }
        const { source, unavailable } = appstrateToolSource({
          spec,
          runId: host.id,
          connection,
          signal: input.signal,
          finishResult: input.finishAppstrateResult,
        });
        const { instructions } = connection;
        appstrate = {
          source,
          manual:
            instructions && source.announced.length > 0
              ? { namespace: spec.namespace, instructions }
              : undefined,
        };
        return { unavailable };
      } catch (error) {
        logger.warn("the Appstrate tools of a run could not be opened", {
          runId: host.id,
          error: getErrorMessage(error),
        });
        warn("appstrate_tools_unavailable", APPSTRATE_TOOLS_UNAVAILABLE);
      }
    }
    const blocked = (spec.toolAllowlist ?? []).filter((name) => spec.blockedTools?.includes(name));
    return { unavailable: blocked.map((name) => ({ name, reason: "blocked_in_space" as const })) };
  };
  /** Hosts `source` on what is known of its tools, else on its first listing, waited for. */
  const hostListed = async (
    opened: OpenedSpec,
    spec: IntegrationSpawnSpec,
    source: ListedToolSource,
  ): Promise<OpenedSpec> => {
    try {
      const announced =
        source.announcedBeforeStart ??
        (await (input.message ? bounded(source.ready, input.message.firstWaitMs) : source.ready));
      if (announced === "timeout") opened.late = true;
      opened.unavailable = source.unavailable;
      // A late one is hosted without a tool: a required one still holds every call of the loop.
      opened.hosted.push({
        spec,
        source: { ...source, announced: announced === "timeout" ? [] : announced },
      });
    } catch (error) {
      opened.failed = { error };
    }
    return opened;
  };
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
        readsFiles: input.message !== undefined,
      });
      apiSources.add(source);
      opened.hosted.push({ spec, source });
    }
    if (spec.sourceKind === "local" && input.startSandbox) {
      // Each version serves its own tools, and only a message lists for the next: any other run waits
      // for its sandbox's report, as a message on another version than the latest.
      const since =
        input.message && !spec.declaredTools
          ? await latestVersionSince(
              spec.integrationId,
              // A system package froze none: it has the one its manifest names.
              host.resolvedIntegrationVersions?.[spec.integrationId]?.version ??
                spec.manifest.version,
            )
          : null;
      const [snapshot] = since
        ? await readToolSnapshots({
            orgId: host.orgId,
            packageId: spec.integrationId,
            connectionIds: [spec.connection?.id ?? null],
            since,
          })
        : [];
      const source = localToolSource({
        ...native,
        run: { id: host.id, orgId: host.orgId, runOrigin: host.runOrigin },
        session: sandbox.promise,
        snapshot: snapshot ?? null,
        lists: since !== null,
        readinessDeadlineMs: input.sandboxReadinessMs ?? input.connectDeadlineMs,
        onLost: (error) => input.onRequiredFailure(spec.integrationId, error),
      });
      if (required || source.announcedBeforeStart === null) startSandbox();
      else source.start = startSandbox;
      return hostListed(opened, spec, source);
    }
    const server = spec.manifest.server;
    if (spec.sourceKind !== "remote") {
      // Under `"*"`, a missing `api_call` is one the manifest hides: the launch starts nothing for
      // one the space blocks.
      const error = spec.toolAllowlist && refuseStart({ definitions: [], unavailable: [] });
      return error ? { ...opened, failed: { error } } : opened;
    }
    if (server?.platformEndpoint) {
      const selected = appstrateToolsOf(spec.toolAllowlist ?? []);
      const goesWithout = (name: string) => runGoesWithout(host, name);
      // No server lists it: the loop's own (`run-question.ts`).
      const asksBlocked =
        spec.toolAllowlist?.includes(ASK_USER_TOOL_NAME) &&
        spec.blockedTools?.includes(ASK_USER_TOOL_NAME);
      const runTools = spec.toolAllowlist && {
        toolAllowlist: spec.toolAllowlist.filter(
          (name) => !selected.includes(name) && !goesWithout(name),
        ),
      };
      const source = platformToolSource({
        ...common,
        spec: { ...spec, ...runTools },
        run: host,
        namedSpaces: host.platformCeiling !== null,
        finishResult: input.finishResult,
      });
      const own =
        selected.length > 0
          ? await openAppstrateTools(
              { ...spec, toolAllowlist: selected },
              holdsAskUser(specTools([spec])),
            )
          : { unavailable: [] };
      // The selected tools the run cannot be given.
      await recordRunObservedTools({
        run: { id: host.id, orgId: host.orgId, runOrigin: host.runOrigin },
        integrationId: spec.integrationId,
        connectionId: spec.connection?.id ?? null,
        unavailable: [
          ...source.exposure.unavailable,
          ...own.unavailable,
          ...(asksBlocked
            ? [{ name: ASK_USER_TOOL_NAME, reason: "blocked_in_space" as const }]
            : []),
        ],
      });
      // Appstrate tools the run is not given leave it a warning, never a failed integration.
      const error =
        selected.length > 0 || spec.toolAllowlist?.some(goesWithout)
          ? null
          : refuseStart(source.exposure);
      if (error) opened.failed = { error };
      else opened.hosted.push({ spec, source });
      if (appstrate) opened.hosted.push({ spec, source: appstrate.source });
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
      inFlight,
      ...(served ? { servedWithoutConnection: served } : {}),
    });
    sessions.push(source);
    return hostListed(opened, spec, source);
  };

  // Each spec under its namespace, allocated in the plan's order (its
  // registration order): its other connections and its `api_call` share it, a colliding id
  // takes `_2`.
  const held = new Map<string, string>();
  for (const spec of input.specs) held.set(spec.namespace, mcpNamespaceSlot(spec.namespace, held));
  const specs = input.specs.map((spec) => ({ ...spec, namespace: held.get(spec.namespace)! }));
  const locals = specs.filter((spec) => spec.sourceKind === "local");
  // Beside the rest: a source with a stored listing does not wait for it.
  if (locals.length > 0 && !input.message) startSandbox();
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
  const absent: Array<{ integrationId: string; error: unknown }> = [];
  /** A spec that did not start: a required one stops the run, another is warned of. */
  const failedToStart = (spec: IntegrationSpawnSpec, error: unknown) => {
    absent.push({ integrationId: spec.integrationId, error });
    if (input.requiredIntegrationIds.has(spec.integrationId)) {
      input.onRequiredFailure(spec.integrationId, error);
    } else {
      warnNotStarted(spec.integrationId, error);
    }
  };
  const hosted: Array<{ spec: IntegrationSpawnSpec; source: ToolSource }> = [];
  const unavailable: Array<{ integrationId: string; reason: UnavailableToolReason }> = [];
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
    for (const { reason } of opened.unavailable ?? []) {
      unavailable.push({ integrationId: spec.integrationId, reason });
    }
    if (opened.late) absent.push({ integrationId: spec.integrationId, error: null });
    if (opened.failed) failedToStart(spec, opened.failed.error);
  });

  dropConnectionParamConflicts(hosted, failedToStart);

  for (const { source } of hosted) {
    if (source.required) continue;
    source.ready.catch((error: unknown) => warnNotStarted(source.integrationId, error));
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
    absent,
    unavailable,
    ...(appstrate?.manual ? { appstrateManual: appstrate.manual } : {}),
    required,
    close: () =>
      (closed ??= Promise.all(sessions.map((s) => s.close())).then(() => cookies.clear())),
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
    // Nobody reviews a local server's listing, and the spec held it to the approvals it carries.
    if (judged.manifest.source?.kind === "local") {
      return judged.policy.blocks.includes(name) ? "pending" : "approved";
    }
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
