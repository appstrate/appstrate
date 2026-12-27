// SPDX-License-Identifier: Apache-2.0

/**
 * How a loop of this process, a run's or a conversation's message's, calls its model.
 *
 * - A model served with a key goes through the llm-proxy, called in process, which holds the
 *   provider's secret: Pi sees the id and URL of `llmProxyClientTarget`.
 * - A subscription's goes to its provider, whose token is read for each request
 *   (`SubscriptionModelRequests`).
 *
 * Either way Pi is given an inert key: it only needs one to count the provider as configured.
 */

import type { ModelCost } from "@appstrate/core/module";
import type { ModelApiShape } from "@appstrate/core/sidecar-types";
import type { TokenUsage } from "@appstrate/core/token-usage";
import { llmProxyClientTarget } from "./llm-proxy-routes.ts";
import { UNKNOWN_INPUT_MODALITIES } from "./model-input.ts";
import type { SubscriptionModelRequests } from "./model-requests.ts";
import {
  addRequestUsage,
  buildPiModel,
  piTokenCounts,
  resolvePiContextWindow,
  type PiModelSpec,
  type PiTokenCounts,
} from "./pi-model.ts";
import { InMemoryCredentialStore, type Api, type Model } from "./pi-sdk.ts";

/** What a binding reads of the platform's resolved model. */
interface BindableModel extends Omit<PiModelSpec, "id" | "baseUrl" | "headers"> {
  /** Upstream id. The binding's `model` may hold it: record an alias's `id`, not Pi's. */
  modelId: string;
}

interface ModelBindingBase {
  /** Fully resolved Pi model. No provider secret is ever stored on this object. */
  model: Model<Api>;
  /** The model declares no window: {@link model} runs on `buildPiModel`'s fallback. */
  windowAssumed?: true;
}

interface PiProxyModelBinding extends ModelBindingBase {
  authMode: "proxy";
  runtimeApiKey: "proxy";
  /** The llm-proxy itself, called in process: no socket and no credential. */
  dispatch: typeof fetch;
  /** llm-proxy owns usage attribution and persistence. */
  metering: { kind: "proxy" };
}

interface PiOAuthModelBinding extends ModelBindingBase {
  authMode: "oauth2";
  runtimeApiKey: "subscription";
  /**
   * How its requests are sent. The credential they carry shapes them too (an Anthropic
   * subscription is recognised by its token).
   */
  requests: SubscriptionModelRequests;
  /** The loop records the usage itself: its calls bypass llm-proxy. */
  metering: { kind: "inline"; cost: ModelCost | null };
}

export type LoopModelBinding = PiProxyModelBinding | PiOAuthModelBinding;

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

/**
 * The usage row of the provider requests a binding made, each request in the tier band it was
 * priced at. Null when llm-proxy meters the binding itself, or when the requests spent nothing.
 */
export function inlineUsageRecord(
  binding: Pick<LoopModelBinding, "model" | "metering">,
  owner: Pick<ChatUsageRecord, "orgId" | "userId" | "chatSessionId" | "presetId">,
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
export function piModelRuntimeOptions() {
  return {
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  } as const;
}

/**
 * `model` as Pi calls it at `target`. Unknown modalities are read as text and image, not
 * `buildPiModel`'s text alone: Pi drops every image of a text-only model.
 */
function boundModel(
  model: BindableModel,
  target: Pick<PiModelSpec, "id" | "baseUrl">,
): ModelBindingBase {
  return {
    model: buildPiModel({ ...model, ...target, input: model.input ?? UNKNOWN_INPUT_MODALITIES }),
    ...(resolvePiContextWindow(model.contextWindow).assumed ? { windowAssumed: true } : {}),
  };
}

/** Null for a shape the llm-proxy does not serve. */
export function createPiProxyModelBinding(args: {
  model: BindableModel & { id: string };
  origin: string;
  dispatch: typeof fetch;
}): PiProxyModelBinding | null {
  const target = llmProxyClientTarget(args.origin, args.model);
  if (!target) return null;
  return {
    ...boundModel(args.model, target),
    authMode: "proxy",
    runtimeApiKey: "proxy",
    dispatch: args.dispatch,
    metering: { kind: "proxy" },
  };
}

/** `model.baseUrl`: the provider's (`https://api.anthropic.com`, `https://chatgpt.com/backend-api`). */
export function createPiOAuthModelBinding(
  model: BindableModel & { baseUrl: string },
  requests: SubscriptionModelRequests,
): PiOAuthModelBinding {
  return {
    ...boundModel(model, { id: model.modelId, baseUrl: model.baseUrl }),
    authMode: "oauth2",
    runtimeApiKey: "subscription",
    requests,
    metering: { kind: "inline", cost: model.cost ?? null },
  };
}
