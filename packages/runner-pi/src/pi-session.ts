// SPDX-License-Identifier: Apache-2.0

/**
 * The one construction of a Pi agent session, shared by `PiRunner` (runs) and the chat's
 * in-process loop: model runtime, credential, isolated resource loader, settings and session,
 * in that order. What the two differ on is a parameter; nothing here knows which one calls.
 */

import { createIsolatedResourceLoader } from "./isolated-resource-loader.ts";
import { piModelRuntimeOptions } from "./model-binding.ts";
import type {
  Api,
  ExtensionFactory,
  Model,
  ModelRuntime,
  PiCodingAgentSdk,
  Transport,
} from "./pi-sdk.ts";
import { replayWithoutStaleThinking } from "./stale-thinking.ts";
import type { ModelReasoningLevel } from "@appstrate/core/model-generation";
import { deriveResponseReserveTokens } from "@appstrate/core/token-budget";
import type { TokenBudget } from "./large-result/token-budget.ts";
import { tellingExhaustedQuota } from "./model-requests.ts";
import type { ModelRequestMeter } from "./transcript/usage.ts";

type CreateSessionOptions = NonNullable<Parameters<PiCodingAgentSdk["createAgentSession"]>[0]>;
type SessionSettings = NonNullable<Parameters<PiCodingAgentSdk["SettingsManager"]["inMemory"]>[0]>;
export type PiAgentSession = Awaited<ReturnType<PiCodingAgentSdk["createAgentSession"]>>["session"];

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
 * - `setRuntimeApiKey` refuses OAuth-only builtins (`openai-codex`).
 */
async function setPiRuntimeCredential(
  modelRuntime: ModelRuntime,
  provider: string,
  apiKey: string,
): Promise<void> {
  modelRuntime.registerProvider(provider, { apiKey });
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

/**
 * Give each call of a message an id of its own before Pi runs it: some models repeat one, and Pi
 * names a call's end and its result by that id alone. A provider reads the `call_id` of Pi's
 * `call_id|item_id`, so that part is what must differ.
 */
const distinctCallIds: ExtensionFactory = (pi) => {
  pi.on("message_end", ({ message }) => {
    if (message.role !== "assistant") return;
    // An id left empty names no call either.
    const taken = new Set([""]);
    let renamed = false;
    const content = message.content.map((part) => {
      if (part.type !== "toolCall") return part;
      const id = part.id.split("|", 1)[0]!;
      if (!taken.has(id)) {
        taken.add(id);
        return part;
      }
      renamed = true;
      // Nine letters and digits: the one form Mistral takes, and every other provider does.
      return { ...part, id: crypto.randomUUID().replaceAll("-", "").slice(0, 9) };
    });
    return renamed ? { message: { ...message, content } } : undefined;
  });
};

type SessionSdk = Pick<
  PiCodingAgentSdk,
  | "calculateContextTokens"
  | "createAgentSession"
  | "DefaultResourceLoader"
  | "estimateTokens"
  | "ModelRuntime"
  | "SettingsManager"
>;

/**
 * Report the context to `budget` at each assistant message, before its calls run: Pi awaits its
 * `message_end` handlers. The context is what the message's usage says; when it states none, the
 * sum of Pi's own estimates of the session's messages, this one included.
 */
function contextReportExtension(
  budget: TokenBudget,
  { contextWindow, maxTokens }: Model<Api>,
  { calculateContextTokens, estimateTokens }: SessionSdk,
): ExtensionFactory {
  const limit = contextWindow - deriveResponseReserveTokens(contextWindow, maxTokens);
  return (pi) => {
    pi.on("message_end", ({ message }, { sessionManager }) => {
      if (message.role !== "assistant") return;
      const held =
        calculateContextTokens(message.usage) ||
        [...sessionManager.buildSessionProjection().messages, message].reduce(
          (sum, each) => sum + estimateTokens(each),
          0,
        );
      budget.startTurn(limit - held);
    });
  };
}

interface PiSessionOptions<S> {
  sdk: SessionSdk;
  cwd: string;
  agentDir: string;
  /** The model as `prepareRequestedThinkingLevel` returned it, with its level and budgets. */
  model: Model<Api>;
  thinkingLevel: ModelReasoningLevel;
  thinkingBudgets: SessionSettings["thinkingBudgets"];
  systemPrompt: string;
  /**
   * Where Pi keeps credentials: `memory` is a fresh store per session that no host login can
   * outrank (`piModelRuntimeOptions`); `authPath` is a file.
   */
  credentials: "memory" | { authPath: string };
  /** Registered under `model.provider`. Absent: none is registered. */
  apiKey?: string;
  extensionFactories: ExtensionFactory[];
  /** The budget those tools' results go through, told the room the context has; `null`: none does. */
  toolBudget: TokenBudget | null;
  /** Provider sampling temperature. Absent: the provider's own. */
  temperature?: number;
  /**
   * Loaded after the temperature extension, so their `before_provider_request` handlers see
   * the payload as it goes on the wire.
   */
  wireExtensionFactories?: ExtensionFactory[];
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
  const { sdk, cwd, agentDir } = options;
  // A session rebuilt from a transcript holds no system message: folding them all into the
  // leading prompt keeps that prompt in its place, on the conversation's every turn.
  const model = {
    ...options.model,
    compat: { ...options.model.compat, supportsMidConvoSystemMessages: false },
  };
  const step = options.step ?? (<T>(_step: PiSessionStep, work: Promise<T>) => work);

  const modelRuntime = await step(
    "modelRuntime",
    sdk.ModelRuntime.create(
      options.credentials === "memory"
        ? piModelRuntimeOptions()
        : { authPath: options.credentials.authPath, modelsPath: null, allowModelNetwork: false },
    ),
  );
  // Under the routing, whose own failures (a timeout, a dead credential) are not the provider's.
  modelRuntime.streamSimple = tellingExhaustedQuota(modelRuntime.streamSimple.bind(modelRuntime));
  options.onModelRuntime?.(modelRuntime);
  replayWithoutStaleThinking(modelRuntime);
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
        // First: the other handlers of a message read the ids its calls run under.
        distinctCallIds,
        ...options.extensionFactories,
        ...(options.toolBudget ? [contextReportExtension(options.toolBudget, model, sdk)] : []),
        ...temperatureExtension(options.temperature),
        ...(options.wireExtensionFactories ?? []),
      ],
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
        // What waits for the model reaches it in one request, not one request each.
        steeringMode: "all",
      }),
      ...(options.builtinTools ? {} : { noTools: "builtin" as const }),
    }),
  );
  return session;
}
