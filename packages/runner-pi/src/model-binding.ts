// SPDX-License-Identifier: Apache-2.0

/**
 * The model-binding seam of an in-process Pi loop.
 *
 * API-key models keep their provider secret behind llm-proxy. Pi sees a proxy
 * URL, the inert runtime key `proxy`, and the model id its wire needs: the
 * Appstrate one, or the upstream one where the URL carries the Appstrate id
 * (`llmProxyClientTarget`). The transport mints a fresh process-local bearer
 * immediately before every model request. OAuth subscriptions use Pi's native
 * provider request shape with the freshly resolved access token held only in the
 * loop's in-memory credential store.
 */

import type {
  ChatUsageRecord,
  SubscriptionChatModel,
  SubscriptionModelRequests,
  ChatModelResolution,
} from "@appstrate/core/chat-contract";
import type { ModelGenerationCapabilities } from "@appstrate/core/model-generation";
import type { ModelCost, ModelInputModality } from "@appstrate/core/module";
import type { PiModelDialect } from "@appstrate/core/sidecar-types";
import type { TokenUsage } from "@appstrate/core/token-usage";
import { llmProxyClientTarget } from "./llm-proxy-routes.ts";
import { UNKNOWN_INPUT_MODALITIES } from "./model-input.ts";
import {
  addRequestUsage,
  buildPiModel,
  piTokenCounts,
  resolvePiContextWindow,
  type PiTokenCounts,
} from "./pi-model.ts";
import { InMemoryCredentialStore, type Api, type ExtensionFactory, type Model } from "./pi-sdk.ts";

/** The fields of a `/api/models` row a binding reads. */
interface ListedModel {
  /** The Appstrate model id: a preset, or an alias. */
  id: string;
  /**
   * The upstream model id. Given an alias, {@link PiProxyModelBinding.model} may hold it: whoever
   * runs the binding records the model under its public name, never under the Pi model's id.
   */
  modelId: string;
  apiShape: string;
  /** Pi registry provider the request is shaped for; `null` for a gateway. */
  pi_provider: string | null;
  /** The Pi dialect of the registry's record; `null` when it keeps none. */
  pi_dialect: PiModelDialect | null;
  generation?: ModelGenerationCapabilities | null;
  input?: ModelInputModality[] | null;
  contextWindow?: number | null;
  maxTokens?: number | null;
  reasoning?: boolean | null;
  cost?: ModelCost | null;
}

/**
 * Unknown modalities are not a refusal: Pi drops every image of a text-only
 * model, so the loop hands it text and image instead of `buildPiModel`'s text default.
 */
function chatInputModalities(
  input: readonly ModelInputModality[] | null | undefined,
): readonly ModelInputModality[] {
  return input ?? UNKNOWN_INPUT_MODALITIES;
}

interface PiChatModelBindingBase {
  /** Fully resolved Pi model. No provider secret is ever stored on this object. */
  model: Model<Api>;
  /** AuthStorage key: the model's Pi provider key. */
  provider: string;
  /** The row declares no window: {@link model} runs on `buildPiModel`'s fallback. */
  windowAssumed?: true;
}

export interface PiProxyModelBinding extends PiChatModelBindingBase {
  authMode: "proxy";
  /**
   * Inert placeholder registered on the runtime so the provider counts as
   * authenticated. It authorizes nothing: {@link authExtension} overwrites the
   * Authorization header on every request, and llm-proxy never forwards it.
   */
  runtimeApiKey: "proxy";
  /** Per-request bearer injection through Pi's provider-header lifecycle hook. */
  authExtension: ExtensionFactory;
  /**
   * How the requests reach llm-proxy when it is this process's own route: the platform app,
   * re-entered in process (`routeModelRequests`). The bearer then never crosses a socket, nor an
   * HTTP proxy of the environment. Absent: a socket to the origin.
   */
  dispatch?: typeof fetch;
  /** llm-proxy owns usage attribution and persistence. */
  metering: { kind: "proxy" };
}

export interface PiOAuthModelBinding extends PiChatModelBindingBase {
  authMode: "oauth2";
  /**
   * The key the provider is registered with, held in memory for this loop only. Pi needs one to
   * count the provider as configured; a routed request carries its own (`ModelRequestAuth`).
   */
  runtimeApiKey: string;
  /** The in-process loop records usage because this call bypasses llm-proxy. */
  metering: { kind: "inline"; cost: ChatUsageRecord["cost"] };
}

/** A chat turn's binding: a subscription's carries how its requests are sent. */
export type ResolvedPiChatModelBinding =
  PiProxyModelBinding | (PiOAuthModelBinding & { requests: SubscriptionModelRequests });

/** The part of a binding its usage row is read from. */
type MeteredBinding = Pick<PiProxyModelBinding | PiOAuthModelBinding, "model" | "metering">;

/** Who a chat usage row is attributed to. */
export type ChatUsageOwner = Pick<
  ChatUsageRecord,
  "orgId" | "userId" | "chatSessionId" | "presetId"
>;

/**
 * The usage row of the provider requests a binding made, each request in the tier band it was
 * priced at. Null when llm-proxy meters the binding itself, or when the requests spent nothing.
 */
export function inlineUsageRecord(
  binding: MeteredBinding,
  owner: ChatUsageOwner,
  requests: readonly Partial<PiTokenCounts>[],
  durationMs: number,
): Omit<ChatUsageRecord, "credentialId"> | null {
  if (binding.metering.kind !== "inline") return null;
  const { cost } = binding.metering;
  const usage = requests.reduce<TokenUsage>(
    (total, request) => addRequestUsage(total, request, cost),
    {},
  );
  return inlineUsageRecordOf(binding, owner, usage, durationMs);
}

/**
 * The usage row of a loop's summed usage (`TranscriptDriver.usage`, banded per request at the
 * binding's rates). Null when llm-proxy meters the binding itself, or when nothing was spent.
 */
export function inlineUsageRecordOf(
  binding: MeteredBinding,
  owner: ChatUsageOwner,
  usage: TokenUsage,
  durationMs: number,
): Omit<ChatUsageRecord, "credentialId"> | null {
  if (binding.metering.kind !== "inline") return null;
  const { cost } = binding.metering;
  const { input, output, cacheRead, cacheWrite } = piTokenCounts(usage);
  if (input + output + cacheRead + cacheWrite === 0) return null;
  return {
    ...owner,
    modelId: binding.model.id,
    apiShape: binding.model.api as ChatUsageRecord["apiShape"],
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    ...(usage.tiers ? { tiers: usage.tiers } : {}),
    cost,
    durationMs,
  };
}

/**
 * The loop already resolves one concrete model before entering Pi. The targeted
 * credential setup refreshes that provider afterwards, so a full catalog and
 * availability refresh during every runtime construction is redundant.
 *
 * The credential store is in memory and fresh per loop. Pi's default is the
 * host's `~/.pi/agent/auth.json`, and a stored credential outranks the key the
 * loop registers: a Pi CLI login on the host would answer for the org's own
 * credential. Nothing is persisted and no store is shared between orgs.
 */
export function piChatModelRuntimeOptions() {
  return {
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  } as const;
}

type PiChatModelBindingResolution =
  | { status: "ready"; binding: ResolvedPiChatModelBinding }
  | { status: "needs-reconnection" }
  | { status: "unsupported" };

/** Inject a fresh process-local bearer into every provider request. */
export function createPiProxyAuthExtension(mintBearer: () => string): ExtensionFactory {
  return (pi) => {
    pi.on("before_provider_headers", (event) => {
      event.headers.authorization = `Bearer ${mintBearer()}`;
    });
  };
}

export function createPiProxyModelBinding(args: {
  model: ListedModel;
  origin: string;
  mintBearer: () => string;
  /** Where llm-proxy is mounted for this bearer. Default: the API callers' mount. */
  mount?: Parameters<typeof llmProxyClientTarget>[2];
  dispatch?: typeof fetch;
}): PiProxyModelBinding | null {
  const target = llmProxyClientTarget(args.origin, args.model, args.mount);
  if (!target) return null;

  const support = args.model.generation?.reasoning.supported;
  const model = buildPiModel({
    ...target,
    // The loopback listing is unprojected: an alias carries its backing's dialect.
    dialect: args.model.pi_dialect,
    apiShape: args.model.apiShape,
    piProvider: args.model.pi_provider,
    reasoning:
      args.model.reasoning ??
      (support && support !== "unknown" ? support === "supported" : undefined),
    input: chatInputModalities(args.model.input),
    cost: args.model.cost,
    contextWindow: args.model.contextWindow,
    maxTokens: args.model.maxTokens,
  });

  return {
    authMode: "proxy",
    model,
    ...(resolvePiContextWindow(args.model.contextWindow).assumed
      ? { windowAssumed: true as const }
      : {}),
    provider: model.provider,
    runtimeApiKey: "proxy",
    authExtension: createPiProxyAuthExtension(args.mintBearer),
    ...(args.dispatch ? { dispatch: args.dispatch } : {}),
    metering: { kind: "proxy" },
  };
}

export function createPiOAuthModelBinding(
  model: SubscriptionChatModel,
  listed: Pick<ListedModel, "pi_provider" | "pi_dialect">,
): PiOAuthModelBinding {
  const piModel = buildPiModel({
    id: model.modelId,
    dialect: listed.pi_dialect,
    apiShape: model.apiShape,
    piProvider: listed.pi_provider,
    baseUrl: model.baseUrl,
    reasoning: model.reasoning,
    input: chatInputModalities(model.input),
    cost: model.cost,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
  });
  return {
    authMode: "oauth2",
    model: piModel,
    ...(resolvePiContextWindow(model.contextWindow).assumed
      ? { windowAssumed: true as const }
      : {}),
    provider: piModel.provider,
    runtimeApiKey: model.accessToken,
    metering: { kind: "inline", cost: model.cost },
  };
}

/** Resolve authentication and model shape before the engine-routing branch. */
export function resolvePiChatModelBinding(args: {
  model: ListedModel;
  subscription: ChatModelResolution;
  origin: string;
  mintBearer: () => string;
  dispatch?: typeof fetch;
}): PiChatModelBindingResolution {
  if (args.subscription.subscription) {
    if ("needsReconnection" in args.subscription) return { status: "needs-reconnection" };
    const { model, requests } = args.subscription;
    const binding = { ...createPiOAuthModelBinding(model, args.model), requests };
    return { status: "ready", binding };
  }
  const binding = createPiProxyModelBinding(args);
  return binding ? { status: "ready", binding } : { status: "unsupported" };
}
