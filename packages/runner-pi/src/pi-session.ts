// SPDX-License-Identifier: Apache-2.0

/**
 * The one construction of a Pi agent session, shared by `PiRunner` (runs) and the chat's
 * in-process loop: model runtime, credential, isolated resource loader, settings and session,
 * in that order. What the two differ on is a parameter; nothing here knows which one calls.
 */

import { createIsolatedResourceLoader } from "./isolated-resource-loader.ts";
import { piChatModelRuntimeOptions } from "./model-binding.ts";
import { ALIAS_PI_PROVIDER_KEY, PI_SDK_VERSION, PI_SDK_VERSION_HEADER } from "./provider-map.ts";
import type {
  Api,
  ExtensionFactory,
  Model,
  ModelRuntime,
  PiCodingAgentSdk,
  Transport,
} from "./pi-sdk.ts";
import type { ModelReasoningLevel } from "@appstrate/core/model-generation";
import type { ModelRequestMeter } from "./transcript/usage.ts";

type CreateSessionOptions = NonNullable<Parameters<PiCodingAgentSdk["createAgentSession"]>[0]>;
type SessionSettings = NonNullable<Parameters<PiCodingAgentSdk["SettingsManager"]["inMemory"]>[0]>;
type PiAgentSession = Awaited<ReturnType<PiCodingAgentSdk["createAgentSession"]>>["session"];

/** A construction step, as {@link PiSessionOptions.step} sees it. */
type PiSessionStep = "modelRuntime" | "credential" | "resourceLoader" | "session";

/**
 * Install an ephemeral, process-local credential on Pi's ModelRuntime.
 *
 * Always a provider overlay (`registerProvider`), never `setRuntimeApiKey`:
 * - an overlaid provider streams each model with the serializer of its OWN
 *   `api`, while an untouched builtin streams every model with the builtin's
 *   single api. A gateway model (no Pi provider) takes the api shape's
 *   fallback key, and `openai` streams Responses only — an
 *   `openai-completions` model POSTed `/responses`;
 * - `setRuntimeApiKey` refuses OAuth-only builtins (`openai-codex`) and drops
 *   a key Pi knows no vendor for ({@link ALIAS_PI_PROVIDER_KEY}).
 */
export async function setPiRuntimeCredential(
  modelRuntime: ModelRuntime,
  provider: string,
  apiKey: string,
): Promise<void> {
  modelRuntime.registerProvider(
    provider,
    provider === ALIAS_PI_PROVIDER_KEY
      ? // Provider-config headers are the only ones `pi-messages` puts on the wire.
        // Alias-only: this header must never reach a vendor provider.
        { apiKey, headers: { [PI_SDK_VERSION_HEADER]: PI_SDK_VERSION } }
      : { apiKey },
  );
}

/** Set the provider sampling temperature on every request; none when `temperature` is unset. */
function temperatureExtension(temperature: number | undefined): ExtensionFactory[] {
  if (temperature === undefined) return [];
  return [
    (pi) => {
      pi.on("before_provider_request", (event) => {
        if (!event.payload || typeof event.payload !== "object") return undefined;
        return { ...event.payload, temperature };
      });
    },
  ];
}

interface PiSessionOptions<S> {
  sdk: Pick<
    PiCodingAgentSdk,
    "createAgentSession" | "DefaultResourceLoader" | "ModelRuntime" | "SettingsManager"
  >;
  cwd: string;
  agentDir: string;
  /** The model as `prepareRequestedThinkingLevel` returned it, with its level and budgets. */
  model: Model<Api>;
  thinkingLevel: ModelReasoningLevel;
  thinkingBudgets: SessionSettings["thinkingBudgets"];
  systemPrompt: string;
  /**
   * Where Pi keeps credentials: `memory` is a fresh store per session that no host login can
   * outrank (`piChatModelRuntimeOptions`); `authPath` is a file.
   */
  credentials: "memory" | { authPath: string };
  /** Registered under `model.provider`. Absent: none is registered. */
  apiKey?: string;
  extensionFactories: ExtensionFactory[];
  /** Provider sampling temperature. Absent: the provider's own. */
  temperature?: number;
  /**
   * Loaded after the temperature extension, so their `before_provider_request` handlers see
   * the payload as it goes on the wire.
   */
  wireExtensionFactories?: ExtensionFactory[];
  skillPaths: string[];
  sessionManager: CreateSessionOptions["sessionManager"];
  compaction: SessionSettings["compaction"];
  retry: SessionSettings["retry"];
  /** Absent: Pi's default. */
  transport?: Transport;
  /** `false`: images are sent as given, never decoded and resized. Absent: Pi's default. */
  autoResizeImages?: false;
  /** Pi's built-in host tools (read, bash, edit, write). Off: extension tools only. */
  builtinTools: boolean;
  /** Called with the runtime before the credential is registered. */
  onModelRuntime?: (modelRuntime: ModelRuntime) => void;
  /** Sees every model request of the session; installed over `onModelRuntime`'s routing. */
  requestMeter: ModelRequestMeter;
  /** Wraps each construction step, to time it or bound it. Default: awaited as is. */
  step?: <T>(step: PiSessionStep, work: Promise<T>) => Promise<T>;
  /** Builds the session in place of the SDK's `createAgentSession`. */
  createAgentSession?: (options: CreateSessionOptions) => Promise<{ session: S }>;
}

/** Build one Pi agent session. */
export async function createPiSession<S = PiAgentSession>(
  options: PiSessionOptions<S>,
): Promise<S> {
  const { sdk, cwd, agentDir, model } = options;
  const step = options.step ?? (<T>(_step: PiSessionStep, work: Promise<T>) => work);

  const modelRuntime = await step(
    "modelRuntime",
    sdk.ModelRuntime.create(
      options.credentials === "memory"
        ? piChatModelRuntimeOptions()
        : { authPath: options.credentials.authPath, modelsPath: null, allowModelNetwork: false },
    ),
  );
  options.onModelRuntime?.(modelRuntime);
  options.requestMeter.install(modelRuntime);
  if (options.apiKey !== undefined) {
    await step("credential", setPiRuntimeCredential(modelRuntime, model.provider, options.apiKey));
  }

  const resourceLoader = await step(
    "resourceLoader",
    createIsolatedResourceLoader({
      DefaultResourceLoader: sdk.DefaultResourceLoader,
      SettingsManager: sdk.SettingsManager,
      cwd,
      agentDir,
      systemPrompt: options.systemPrompt,
      extensionFactories: [
        ...options.extensionFactories,
        ...temperatureExtension(options.temperature),
        ...(options.wireExtensionFactories ?? []),
      ],
      skillPaths: options.skillPaths,
    }),
  );

  const createAgentSession = (options.createAgentSession ?? sdk.createAgentSession) as (
    options: CreateSessionOptions,
  ) => Promise<{ session: S }>;
  const { session } = await step(
    "session",
    createAgentSession({
      cwd,
      agentDir,
      model,
      thinkingLevel: options.thinkingLevel,
      modelRuntime,
      resourceLoader,
      sessionManager: options.sessionManager,
      settingsManager: sdk.SettingsManager.inMemory({
        compaction: options.compaction,
        thinkingBudgets: options.thinkingBudgets,
        ...(options.transport ? { transport: options.transport } : {}),
        ...(options.autoResizeImages === false ? { images: { autoResize: false } } : {}),
        retry: options.retry,
      }),
      ...(options.builtinTools ? {} : { noTools: "builtin" as const }),
    }),
  );
  return session;
}
