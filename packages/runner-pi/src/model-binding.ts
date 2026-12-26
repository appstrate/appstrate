// SPDX-License-Identifier: Apache-2.0

/**
 * The model-binding seam of an in-process Pi loop.
 *
 * API-key models keep their provider secret behind llm-proxy. Pi sees the
 * id and URL of `llmProxyClientTarget` and the inert runtime key `proxy`; a run's
 * transport sends its token, a conversation's message is served without one. OAuth
 * subscriptions use Pi's native provider request shape, under the inert runtime key
 * `subscription`: the token is read for each request (`SubscriptionModelRequests`).
 */

import type { ModelGenerationCapabilities } from "@appstrate/core/model-generation";
import type { ModelCost, ModelInputModality } from "@appstrate/core/module";
import type { ModelApiShape, PiModelDialect } from "@appstrate/core/sidecar-types";
import type { TokenUsage } from "@appstrate/core/token-usage";
import { llmProxyClientTarget } from "./llm-proxy-routes.ts";
import { UNKNOWN_INPUT_MODALITIES } from "./model-input.ts";
import type { SubscriptionModelRequests } from "./model-requests.ts";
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
  id: string;
  /** Upstream id. The binding's `model` may hold it: record an alias's `id`, not Pi's. */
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

/** A subscription's model, called at its provider with the subscription's own token. */
export interface SubscriptionChatModel extends Pick<
  ListedModel,
  "modelId" | "input" | "contextWindow" | "maxTokens" | "reasoning" | "cost"
> {
  apiShape: ModelApiShape;
  /** Provider upstream base URL (`https://api.anthropic.com`, `https://chatgpt.com/backend-api`). */
  baseUrl: string;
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
  /**
   * Per-request bearer injection through Pi's provider-header lifecycle hook. Absent when
   * {@link dispatch} serves the call itself and reads no credential.
   */
  authExtension?: ExtensionFactory;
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
   * Inert: Pi only needs a key to count the provider as configured. Every request carries the
   * credential `requests` gives it, which shapes it too (an Anthropic subscription is recognised
   * by its token).
   */
  runtimeApiKey: "subscription";
  /** The in-process loop records usage because this call bypasses llm-proxy. */
  metering: { kind: "inline"; cost: ChatUsageRecord["cost"] };
}

/** A hosted loop's binding, a run's or a message's: a subscription's carries how its requests are sent. */
export type LoopModelBinding =
  PiProxyModelBinding | (PiOAuthModelBinding & { requests: SubscriptionModelRequests });

/** The usage of a call that belongs to a conversation and to none of its messages, its title's. */
export interface ChatUsageRecord {
  orgId: string;
  userId: string;
  /** Stored as `llm_usage.chat_session_id`. */
  chatSessionId: string;
  /** Appstrate preset id (org model row id) — stored as `llm_usage.model`. */
  presetId: string;
  /** Real upstream model id — stored as `llm_usage.real_model`. */
  modelId: string;
  /** Pi `MODEL_API` shape — stored as `llm_usage.api`. */
  apiShape: ModelApiShape;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  /** The turn's tier bands (`TokenUsage.tiers`): its summed counters lose which call hit a tier. */
  tiers?: TokenUsage["tiers"];
  /**
   * Model's catalog per-1M-token rates, or null when the catalog has none: the ledger computes
   * the cost from them, by the formula of every other row.
   */
  cost: ModelCost | null;
  /** The credential that served the turn (`llm_usage.credential_id`), or null. */
  credentialId: string | null;
  durationMs: number;
}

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
  mintBearer?: () => string;
  /** Where llm-proxy is mounted for this bearer. Default: the API callers' mount. */
  mount?: Parameters<typeof llmProxyClientTarget>[2];
  dispatch?: typeof fetch;
}): PiProxyModelBinding | null {
  const target = llmProxyClientTarget(args.origin, args.model, args.mount);
  if (!target) return null;

  const support = args.model.generation?.reasoning.supported;
  const model = buildPiModel({
    ...target,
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
    ...(args.mintBearer ? { authExtension: createPiProxyAuthExtension(args.mintBearer) } : {}),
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
    runtimeApiKey: "subscription",
    metering: { kind: "inline", cost: model.cost ?? null },
  };
}
