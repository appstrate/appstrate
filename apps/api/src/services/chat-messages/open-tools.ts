// SPDX-License-Identifier: Apache-2.0

/**
 * Opens the tools of one message as any hosted run's are (`openRunToolSources`), with what its
 * conversation has of its own: its access to the platform's server (credential, address, kept
 * listing), what it adds to a result, its launch of runs (`run-tools.ts`) and its `read_resource`.
 */

import type { AppstrateManual } from "@appstrate/afps-runtime/bundle";
import { PLATFORM_INTEGRATION_ID, platformOwnName } from "@appstrate/core/integration";
import { isLookupTool } from "@appstrate/core/mcp-presentation";
import {
  REMOTE_INTEGRATION_CONNECT_DEADLINE_MS,
  type IntegrationSpawnSpec,
} from "@appstrate/core/sidecar-types";
import { SKILL_DEFINITION_META_KEY } from "@appstrate/core/skill-uri";
import type { InlineRunModel } from "@appstrate/core/start-run-client";
import { untilAborted, type ExtensionFactory } from "@appstrate/runner-pi";
import type { FileDelivery } from "@appstrate/runner-pi/file-input";
import type { TurnPdfInput } from "@appstrate/runner-pi/pdf-input";
import {
  finishIntegrationResult,
  finishPlatformResult,
} from "@appstrate/runner-pi/platform-result";
import { READ_RESOURCE_TOOL } from "@appstrate/runner-pi/read-resource-tool";
import type { AppstrateConnection } from "../run-loop/tool-sources/appstrate-source.ts";
import { isShuttingDown } from "../../middleware/shutdown-gate.ts";
import { signRunToken } from "../../lib/run-token.ts";
import type { ServedWithoutConnection } from "../integration-connection-resolver.ts";
import {
  assertSandboxBackend,
  getSandboxBackend,
  sandboxBackendResources,
} from "../orchestrator/sandbox-backends.ts";
import { getPlatformRunLimits, resolveAgentResources } from "../run-limits.ts";
import {
  openSandboxSession,
  platformTimeoutBootGraceMs,
  releaseSandbox,
  type SandboxSession,
} from "../run-loop/sandbox-session.ts";
import {
  openRunToolSources,
  RequiredIntegrationUnavailableError,
  type RunToolHost,
  type RunToolSources,
} from "../run-loop/tool-sources/index.ts";
import { createCallPresentations, type CallPresentations } from "./call-presentation.ts";
import { listForNextMessage } from "./late-listing.ts";
import { finishServerResult, messageResultOptions, type SentResult } from "./message-results.ts";
import { openMessageConnection, type PlatformMcpAccess } from "./platform-connection.ts";
import { noToolText, notStartedText } from "./left-out.ts";
import { messageReadResource, type MessageLargeResults } from "./read-resource.ts";
import { runToolExtensions, START_RUN_TOOL } from "./run-tools.ts";
import type { PiTurnBudget } from "./tool-result.ts";
import type { TurnSpaces } from "./turn-spaces.ts";
import type { UserEntryBody } from "./user-entry.ts";

/** The longest integrations whose tools are unknown hold the first word of a message. */
const FIRST_TOOLS_WAIT_MS = 10_000;

/** What a message's tools are opened with, its loop aside. */
export interface MessageToolsAccess extends PlatformMcpAccess {
  /** The message's run, as its tools act for it. */
  host: RunToolHost;
  /** The integrations it holds (`resolveMessageTools`). */
  specs: readonly IntegrationSpawnSpec[];
  /** Those of them it cannot go without. */
  requiredIntegrationIds: ReadonlySet<string>;
  servedWithoutConnection: readonly ServedWithoutConnection[];
  /** Its sandbox holds a workspace. */
  sandboxWorkspace: boolean;
  /** Its sandbox starts: `gone` settles once it is removed, which the message does not wait for. */
  onSandbox: (gone: Promise<void>) => void;
  /** Test seam: how long unknown tools hold the message. Default {@link FIRST_TOOLS_WAIT_MS}. */
  firstToolsWaitMs?: number;
  /** It launches runs: `start_run` is held, and `continue_run` with it. */
  launchesRuns: boolean;
  /** What the tools read and record of the conversation. */
  organization: TurnSpaces;
  /** Where the server's listing is kept from one message to the next; absent, it is listed anew. */
  surfaceKey?: string;
  /**
   * The model the person chose for the message's INLINE runs (the composer's opt-in): handed to the
   * launch client, which refuses a tool call that names another.
   */
  inlineRunModel?: InlineRunModel;
  /** `search` finds each skill by its draft, as the message's catalogue lists it. */
  skillDrafts?: boolean;
}

export interface OpenMessageToolsInput extends MessageToolsAccess {
  /**
   * The parts of the message answered, for `continue_run` to send its text; absent when none is
   * (the end of a run opened it).
   */
  userParts?: UserEntryBody["parts"];
  /** The message's own: aborting it ends every call. */
  signal: AbortSignal;
  turnBudget: PiTurnBudget;
  fileDelivery: FileDelivery;
  pdfInput?: TurnPdfInput;
  /** Owned by the caller, which disposes of it. */
  largeResults: MessageLargeResults;
  /** An integration the message cannot go without failed to start, at its opening or after. */
  onRequiredFailure: (error: RequiredIntegrationUnavailableError) => void;
}

export interface OpenedMessageTools {
  extensionFactories: ExtensionFactory[];
  /** What the platform's server says of its tools; absent when the message holds none. */
  manual?: AppstrateManual;
  /** What the message goes without once its integrations are opened, as its model is told. */
  notStarted?: string;
  /** The tools whose calls only look things up (`isLookupTool`), by the name the model calls. */
  lookupTools: ReadonlySet<string>;
  /** How the platform announces each call it serves is shown. */
  callPresentations: CallPresentations;
  surfaceCached: boolean;
  /** `SandboxSession.flushCalls` of the sandbox its calls opened, when one did. Never rejects. */
  flushCalls(): Promise<void>;
  /** Idempotent. */
  close(): Promise<void>;
}

/** Rejects, with nothing left open, when the platform's server cannot be listed. */
export async function openMessageTools(input: OpenMessageToolsInput): Promise<OpenedMessageTools> {
  const { host, organization, turnBudget } = input;
  const connection = await openMessageConnection(input, {
    surfaceKey: input.surfaceKey,
    signal: input.signal,
  });
  // Whatever ends the message ends what is still starting for it.
  const closing = new AbortController();
  const signal = AbortSignal.any([input.signal, closing.signal]);
  let releaseSandboxOf: (() => void) | undefined;
  // Once it has opened: a sandbox still starting has served no call.
  let sandbox: SandboxSession | undefined;
  let opened: RunToolSources | undefined;

  // What the server sent for each call, by the call's own arguments: a source's result reaches its
  // finisher projected for the model.
  const sent = new WeakMap<object, SentResult>();
  let presentations: CallPresentations | undefined;
  const appstrate: AppstrateConnection = {
    ...connection,
    callTool: async (tool, args, { signal: callSignal, toolCallId }) => {
      const client = await untilAborted(connection.client(), callSignal);
      const result = await client.callTool(
        { name: tool.name, arguments: args },
        {
          signal: callSignal,
          ...(input.skillDrafts && tool.name === "search"
            ? { meta: { [SKILL_DEFINITION_META_KEY]: "draft" } }
            : {}),
          // Asking for progress is what has the platform announce the call's presentation.
          onProgress: (progress) => {
            if (toolCallId !== undefined) presentations?.heard(toolCallId, progress);
          },
        },
      );
      sent.set(args, { tool, result });
      return result;
    },
  };

  const options = messageResultOptions(input);
  try {
    const sources = (opened = await openRunToolSources({
      host,
      specs: input.specs,
      requiredIntegrationIds: input.requiredIntegrationIds,
      servedWithoutConnection: input.servedWithoutConnection,
      message: { firstWaitMs: input.firstToolsWaitMs ?? FIRST_TOOLS_WAIT_MS },
      signal,
      // The model is told what did not start; the conversation shows none of it.
      emit: () => {},
      connectDeadlineMs: REMOTE_INTEGRATION_CONNECT_DEADLINE_MS,
      finishResult: (result, call) =>
        call.integrationId === PLATFORM_INTEGRATION_ID
          ? finishPlatformResult(
              result,
              { ...call, toolName: platformOwnName(call.toolName) },
              options,
            )
          : finishIntegrationResult(result, call, options),
      finishAppstrateResult: (visible, call) =>
        finishServerResult(visible, call, sent.get(call.args)!, organization, options),
      onRequiredFailure: (integrationId, error) => {
        if (!signal.aborted) {
          input.onRequiredFailure(new RequiredIntegrationUnavailableError(integrationId, error));
        }
      },
      appstrate,
      startSandbox: async (specs) => {
        assertSandboxBackend();
        const backend = getSandboxBackend()!;
        const opening = openSandboxSession({
          runId: host.id,
          plan: {
            runToken: signRunToken(host.id),
            timeout: Math.max(1, turnBudget.deadlineAt - Date.now()) / 1000,
            resources: resolveAgentResources(
              null,
              getPlatformRunLimits(),
              sandboxBackendResources(),
            ),
          },
          workspace: input.sandboxWorkspace,
          specs,
          signal,
          backend,
          connectDeadlineMs: REMOTE_INTEGRATION_CONNECT_DEADLINE_MS,
          bootGraceMs: platformTimeoutBootGraceMs(),
        });
        const gone = Promise.withResolvers<void>();
        input.onSandbox(gone.promise);
        releaseSandboxOf = () => gone.resolve(releaseSandbox(opening, backend, host.id));
        void opening.then(
          (session) => {
            sandbox = session;
          },
          () => {},
        );
        return opening;
      },
      sandboxReadinessMs: platformTimeoutBootGraceMs(),
    }));
    const held = new Set(sources.announced.map(({ integrationId }) => integrationId));
    const told = new Set([
      PLATFORM_INTEGRATION_ID,
      ...held,
      ...sources.absent.map(({ integrationId }) => integrationId),
    ]);
    const silent = new Set(input.specs.map(({ integrationId }) => integrationId)).difference(told);
    const notStarted = [
      ...(sources.absent.length > 0 ? [notStartedText(sources.absent, held)] : []),
      ...[...silent].map((id) =>
        noToolText(
          id,
          sources.unavailable.flatMap((tool) => (tool.integrationId === id ? [tool.reason] : [])),
        ),
      ),
    ].join("\n");
    const announced = sources.announced.map(({ definition }) => definition.descriptor);
    const listed = new Set(connection.tools.map(({ name }) => name));
    const callPresentations = createCallPresentations(
      new Set(
        sources.announced.flatMap(({ integrationId, definition: { descriptor } }) =>
          integrationId === PLATFORM_INTEGRATION_ID && listed.has(platformOwnName(descriptor.name))
            ? [descriptor.name]
            : [],
        ),
      ),
    );
    presentations = callPresentations;
    const startRun = input.launchesRuns
      ? connection.tools.find(({ name }) => name === START_RUN_TOOL)
      : undefined;
    return {
      // One order from a message to the next: the provider's prompt cache opens on the tools.
      extensionFactories: [
        ...sources.factories,
        ...(startRun
          ? runToolExtensions(startRun, {
              origin: new URL(input.url).origin,
              headers: input.headers,
              organization,
              userParts: input.userParts ?? [],
              fetch: input.fetch,
              signal,
              turnBudget,
              ...(input.inlineRunModel ? { inlineRunModel: input.inlineRunModel } : {}),
            })
          : []),
        messageReadResource({ ...input, client: connection.client }),
      ],
      ...(sources.appstrateManual ? { manual: sources.appstrateManual } : {}),
      ...(notStarted ? { notStarted } : {}),
      // `read_resource` is the chat's own, and only reads.
      lookupTools: new Set([
        ...announced.filter(isLookupTool).map(({ name }) => name),
        READ_RESOURCE_TOOL,
      ]),
      callPresentations,
      surfaceCached: connection.surfaceCached,
      flushCalls: async () => sandbox?.flushCalls(),
      close: async () => {
        // Cut with the message, a slow server's first listing would start over at each one.
        if (!input.signal.aborted && !isShuttingDown()) {
          for (const spec of sources.unlisted) void listForNextMessage(host, spec);
        }
        closing.abort(new Error("The message ended"));
        releaseSandboxOf?.();
        await Promise.all([sources.close(), connection.close()]);
      },
    };
  } catch (err) {
    closing.abort(err);
    releaseSandboxOf?.();
    await Promise.all([opened?.close(), connection.close()]);
    throw err;
  }
}
