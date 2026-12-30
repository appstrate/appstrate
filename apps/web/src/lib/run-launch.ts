// SPDX-License-Identifier: Apache-2.0

import type { AgentMessageDeclaration, LaunchMessage } from "@appstrate/core/agent-message";
import { isUploadUri } from "@appstrate/core/file-uri";
import type { SchemaWrapper } from "@appstrate/core/form";
import type { AgentInputSettings } from "@appstrate/core/input-resolution";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { RunWithOptionsSubmit } from "../components/run-with-options-modal";
import { ApiError } from "../api/errors";
import {
  changedInputValues,
  messageInputValues,
  sameInputValue,
  type MessageParameters,
} from "./agent-input";
import { withDeclaredConnections } from "./connection-set";
import { splitPackageRef } from "./package-paths";
import { runSaid } from "./run-said";
import { scopeHeader } from "./scoping-headers";
import { replayVersion } from "./version-selector";
import {
  integrationIdOfField,
  missingConnectionErrors,
  type MissingIntegrationFieldError,
} from "./connection-choice";

export type ConnectionPicks = Record<string, string[]>;

export interface RunLaunch {
  /** What is said to the agent, apart from its parameters. */
  message?: LaunchMessage;
  input?: Record<string, unknown>;
  /** Replay a prior run, under its own `message` and `input`, each where it is absent. */
  rerun_from?: string;
  /** The finished run this one continues. Never beside `rerun_from`, which continues the same run by itself. */
  previous_response_id?: string;
  /** The conversation of the chat this run is a message of. */
  agent_conversation_id?: string;
  /** Forwarded as `?version=`; omitted = the API's published-when-exists default. `"draft"` needs `home_writable` (`defaultRunVersion`). */
  version?: string;
  /** Per-integration connection sets chosen for THIS run only (the launch override). */
  connectionOverrides?: ConnectionPicks;
  modelId?: string;
  generation?: ModelGenerationSettings;
  /** `{ "@scope/skill": "draft" | "<semver|dist-tag>" }`; "draft" runs the working copy, else replaces the manifest pin. */
  dependencyOverrides?: Record<string, string>;
}

/** It names `spaceId` itself, so the launch never depends on the address it leaves from. */
export function runAgentRequest(packageId: string, launch: RunLaunch, spaceId: string | null) {
  const {
    message,
    input,
    rerun_from,
    previous_response_id,
    agent_conversation_id,
    version,
    connectionOverrides,
    modelId,
    generation,
    dependencyOverrides,
  } = launch;
  return {
    params: {
      path: splitPackageRef(packageId),
      // Pass-through, NO default: omitted `version` means the server's default (`published`);
      // "run the working copy" is `version: "draft"` at the call site, never inferred here.
      query: { version },
      header: scopeHeader({ spaceId }),
    },
    body: {
      ...(message !== undefined ? { message } : {}),
      // The spec types free-form input as `Record<string, never>`; the server validates it.
      ...(input !== undefined ? { input: input as Record<string, never> } : {}),
      ...(rerun_from !== undefined ? { rerun_from } : {}),
      ...(previous_response_id !== undefined ? { previous_response_id } : {}),
      ...(agent_conversation_id !== undefined ? { agent_conversation_id } : {}),
      ...(connectionOverrides !== undefined ? { connection_overrides: connectionOverrides } : {}),
      ...(modelId !== undefined ? { modelId } : {}),
      ...(generation !== undefined ? { generation } : {}),
      ...(dependencyOverrides !== undefined ? { dependency_overrides: dependencyOverrides } : {}),
    },
  };
}

/**
 * `launch` with uploads that serve now (`live`): one lasts a while, and what names it may leave long
 * after, from a form left open or on a second try.
 */
export async function withLiveUploads(
  launch: RunLaunch,
  live: (uri: string) => Promise<string>,
): Promise<RunLaunch> {
  const now = async <T>(value: T) => (isUploadUri(value) ? live(value) : value);
  const { message, input } = launch;
  const [files, values] = await Promise.all([
    message?.files && Promise.all(message.files.map(now)),
    input &&
      Promise.all(
        Object.entries(input).map(
          async ([name, value]) =>
            [
              name,
              await (Array.isArray(value) ? Promise.all(value.map(now)) : now(value)),
            ] as const,
        ),
      ),
  ]);
  return {
    ...launch,
    ...(files && { message: { ...message, files } }),
    ...(values && { input: Object.fromEntries(values) }),
  };
}

/** Lets one launch through at a time: a mutation's `isPending` is render state, so two clicks in one frame both read it `false`. */
export function launchFlight(onBusyChange: (busy: boolean) => void): {
  /** A call while one is in flight is dropped. */
  run: (
    start: () => Promise<unknown>,
    handlers: { onSuccess?: () => void; onError?: (error: Error) => void },
  ) => void;
  /** Stops reporting the launch in flight; it keeps the slot until it settles. */
  forget: () => void;
} {
  let busy = false;
  let reported: object | null = null;
  return {
    run: (start, handlers) => {
      if (busy) return;
      busy = true;
      onBusyChange(true);
      const flight = {};
      reported = flight;
      void start()
        .then(
          () => {
            if (reported === flight) handlers.onSuccess?.();
          },
          (error: Error) => {
            if (reported === flight) handlers.onError?.(error);
          },
        )
        .finally(() => {
          busy = false;
          onBusyChange(false);
        });
    },
    forget: () => {
      reported = null;
    },
  };
}

/**
 * Replay of a launch, or of an answer, a `409 missing_integration_connection` refused: under `chosen`,
 * the sets the recovery modal shows, in place of its own picks for the refused integrations. Stated,
 * not left to the server: a run that goes on from a question keeps the picks of the run that asked,
 * the refused one included.
 */
export function retryLaunch<L extends Pick<RunLaunch, "connectionOverrides">>(
  launch: L,
  errors: readonly MissingIntegrationFieldError[],
  chosen: ConnectionPicks,
): L {
  const refused = new Set(errors.map((e) => integrationIdOfField(e.field)));
  const kept = Object.entries(launch.connectionOverrides ?? {}).filter(([id]) => !refused.has(id));
  const picks = { ...Object.fromEntries(kept), ...chosen };
  return { ...launch, connectionOverrides: Object.keys(picks).length > 0 ? picks : undefined };
}

/** What is said to the agent and, apart, its parameters: each is there for what it holds alone. */
export type LaunchContent = Pick<RunLaunch, "message" | "input">;

const launchContent = (
  message: LaunchMessage | undefined,
  input: Record<string, unknown>,
): LaunchContent => ({
  ...(message ? { message } : {}),
  ...(Object.keys(input).length > 0 ? { input } : {}),
});

/** `message` as a launch brings it: none when nothing is written and no file comes with it. */
function launchMessage({ text = "", files = [] }: LaunchMessage): LaunchMessage | undefined {
  const said = text.trim();
  if (!said && files.length === 0) return undefined;
  return { ...(said ? { text: said } : {}), ...(files.length > 0 ? { files } : {}) };
}

/** What of `message` a launch brings an agent that `takes` one, or none (`null`). */
export const takenMessage = (
  takes: AgentMessageDeclaration | null,
  { text, files }: LaunchMessage,
): LaunchMessage | undefined =>
  takes ? launchMessage({ text, files: takes.attachments ? files : [] }) : undefined;

/** What a message to an agent launches: what it says and, apart, the `parameters` that go with it. */
export function launchFromMessage(
  parameters: MessageParameters | null,
  { text, files, ...given }: { text: string } & Parameters<typeof messageInputValues>[1],
): LaunchContent {
  const attached = files.flatMap(({ place, uri }) => (place === null && uri ? [uri] : []));
  return launchContent(
    launchMessage({ text, files: attached }),
    parameters ? messageInputValues(parameters, { files, ...given }) : {},
  );
}

/** What a launch form sends: the message written in it, and the parameters it changes. */
export const launchFromForm = (
  {
    takes,
    wrapper,
    settings,
  }: {
    takes: AgentMessageDeclaration | null;
    wrapper: SchemaWrapper;
    settings: AgentInputSettings;
  },
  { message, values }: { message: LaunchMessage; values: Record<string, unknown> },
): LaunchContent =>
  launchContent(takenMessage(takes, message), changedInputValues(wrapper, settings, values));

/** What was said to `run`, for a form to say it again. */
export function saidAgain(run: EnrichedRun): LaunchMessage {
  const said = runSaid(run);
  return { text: said?.text ?? "", files: said?.files.map(({ uri }) => uri) ?? [] };
}

/**
 * What a form changed of `run`, whose replay takes the rest from it. `values` once a parameter was
 * changed, and then all of them, even none: they stand for the run's.
 */
export function changedFromRun(
  run: EnrichedRun,
  takes: AgentMessageDeclaration | null,
  { message, values }: { message: LaunchMessage; values?: Record<string, unknown> },
): LaunchContent {
  const said = takenMessage(takes, message);
  const same = sameInputValue(said, launchMessage(saidAgain(run)));
  return { ...(said && !same ? { message: said } : {}), ...(values ? { input: values } : {}) };
}

/** Whether `run` answered a question: launched again, it gives the same answer, never another. */
export const gaveAnswer = (run: Pick<EnrichedRun, "previous_run">): boolean =>
  run.previous_run?.status === "input_required";

/**
 * « Relancer »: the definition `run` executed, as far as this caller may replay it. `changed`: what
 * the reader changed of it ({@link changedFromRun}); the server replays the run's own for the rest.
 */
export function replayLaunch(
  run: Pick<EnrichedRun, "id" | "version_ref">,
  homeWritable: boolean | undefined,
  changed?: LaunchContent,
): RunLaunch {
  return { rerun_from: run.id, ...changed, version: replayVersion(run.version_ref, homeWritable) };
}

export interface LaunchRefusal {
  errors: MissingIntegrationFieldError[];
  /** The refused version (the 409's `version_ref`, or the one the page reads readiness for). */
  version: string | undefined;
}

/** The integration items of a readiness verdict, as the launch's 409 would answer them; `null` when none. */
export function readinessRefusal(
  readiness: { errors: readonly { field: string }[] } | undefined,
  version: string | undefined,
): LaunchRefusal | null {
  const errors = (readiness?.errors ?? []).filter((e) => e.field.startsWith("integrations."));
  return errors.length > 0 ? { errors: errors as MissingIntegrationFieldError[], version } : null;
}

/** The `409 missing_integration_connection` of a launch; `null` for any other error. */
export function launchRefusal(err: unknown): LaunchRefusal | null {
  const errors = missingConnectionErrors(err);
  if (!errors || !(err instanceof ApiError)) return null;
  const version = err.details?.version_ref;
  return { errors, version: typeof version === "string" ? version : undefined };
}

/**
 * The launch "Lancer avec options…" sends: an option rides only when set. Connection
 * picks are narrowed to `declaredIntegrations`; while unknown every pick rides (dropped,
 * the run could bind another account, whereas the server refuses an undeclared key, 400).
 */
export function launchFromOptions({
  message,
  input,
  version,
  overrides,
  declaredIntegrations,
  dependencyOverrides,
}: RunWithOptionsSubmit): RunLaunch {
  const {
    model_id_override: modelId,
    generation_config_override: generation,
    connection_overrides: connectionOverrides,
  } = withDeclaredConnections(overrides, declaredIntegrations);
  return {
    ...(message ? { message } : {}),
    ...(input ? { input } : {}),
    version,
    ...(modelId ? { modelId } : {}),
    ...(generation ? { generation } : {}),
    ...(connectionOverrides ? { connectionOverrides } : {}),
    ...(Object.keys(dependencyOverrides).length > 0 ? { dependencyOverrides } : {}),
  };
}

/** What a launch with no override resolves to: the agent's setting, else the org default (also past a gone or unusable setting, as the server does). */
export function inheritedEntry<T extends { id: string }>(
  entries: readonly T[] | undefined,
  agentSettingId: string | null,
  orgDefault: T | undefined,
  usable: (entry: T) => boolean,
): T | undefined {
  const setting = entries?.find((entry) => entry.id === agentSettingId);
  return setting && usable(setting) ? setting : orgDefault;
}
