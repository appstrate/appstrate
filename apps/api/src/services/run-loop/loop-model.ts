// SPDX-License-Identifier: Apache-2.0

/**
 * How a loop this process hosts calls its model: a run's (`run-launcher/in-process.ts`), a chat
 * message's and its conversation's title (`chat-messages/model.ts`).
 */

import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import { db } from "@appstrate/db/client";
import { getEnv } from "@appstrate/env";
import { PLATFORM_MODEL_TRANSPORT, type PiRunnerOptions } from "@appstrate/runner-pi";
import {
  createPiOAuthModelBinding,
  createPiProxyModelBinding,
  type LoopModelBinding,
} from "@appstrate/runner-pi/model-binding";
import { isBlockedEgressUrl } from "../../lib/egress-host-guard.ts";
import { invalidRequest } from "../../lib/errors.ts";
import { inProcessLlmProxy, type LlmProxyCaller } from "../llm-proxy/call.ts";
import type { OAuthToken } from "../model-providers/credentials.ts";
import { subscriptionModelRequests } from "../model-providers/subscription-requests.ts";
import { refreshRunOAuthToken, resolveRunOAuthToken } from "../model-providers/token-resolver.ts";
import type { ResolvedModel } from "../org-models.ts";
import { IN_PROCESS_PLATFORM_ORIGIN } from "../run-launcher/run-transport.ts";
import {
  assertOauthRunNotAliased,
  resolveCredentialDelivery,
} from "../run-launcher/subscription-run-policy.ts";
import { refuseReservedForDeletion, requireAttributableRun } from "../state/runs.ts";

/** What a test replaces of a subscription's token door; production leaves both unset. */
export interface ModelTokenDeps {
  /** The subscription token of an OAuth model's credential, refreshed when near its expiry. */
  resolveOAuthToken?: (credentialId: string, orgId: string) => Promise<OAuthToken>;
  /** A new token for that credential, after the provider refused the last one. */
  refreshOAuthToken?: (credentialId: string, orgId: string) => Promise<OAuthToken>;
}

export interface LoopModelInput {
  /** The run that spends: the row the subscription's token is read under. */
  run: { id: string; orgId: string };
  model: ResolvedModel;
  /** Who the llm-proxy records the calls for, when they are not the run's own: a title's. */
  spender?: Pick<LlmProxyCaller, "principal" | "chatSessionId">;
  /** Told of a subscription token the run can never have. */
  onDead?: (error: unknown) => void;
  deps?: ModelTokenDeps;
}

/**
 * Binds `model` for a loop: the llm-proxy for a key; the subscription directly, under the
 * llm-proxy's stream bounds. Reads nothing: a subscription's first token is read on the first
 * request, once the run's row exists.
 */
export function bindLoopModel({
  run,
  model,
  spender,
  onDead,
  deps = {},
}: LoopModelInput): LoopModelBinding {
  const delivery = resolveCredentialDelivery(model);
  assertOauthRunNotAliased({
    isOauthCredential: delivery.route === "sidecar",
    aliased: model.aliased,
  });
  if (isBlockedEgressUrl(model.baseUrl)) throw blockedBaseUrl(model);
  const listed = { pi_provider: model.piProvider, pi_dialect: model.dialect };
  if (delivery.route === "sidecar") {
    const { credentialId } = delivery;
    // The run's own door: its pin, its organization and its payer are checked at each read.
    const {
      resolveOAuthToken = (id: string) => resolveRunOAuthToken(run.id, id),
      refreshOAuthToken = (id: string) => refreshRunOAuthToken(run.id, id),
    } = deps;
    // The token is held in this loop's memory and never handed to a tool.
    const requests = subscriptionModelRequests({ orgId: run.orgId, credentialId }, model.modelId, {
      read: () => resolveOAuthToken(credentialId, run.orgId),
      refresh: () => refreshOAuthToken(credentialId, run.orgId),
      ...(onDead ? { onDead } : {}),
    });
    return { ...createPiOAuthModelBinding(model, listed), requests };
  }
  // The llm-proxy serves the model the run or the message is pinned to, whatever id the request
  // names: here the one its readers know.
  const binding = createPiProxyModelBinding({
    model: { ...model, ...listed, id: publicModelName(model) },
    origin: IN_PROCESS_PLATFORM_ORIGIN,
    dispatch: inProcessLlmProxy({
      principal: { kind: "run", orgId: run.orgId },
      chatSessionId: null,
      ...spender,
      runId: spender ? null : run.id,
      payerUserId: model.payerUserId ?? null,
      runCredentialId: model.aliased ? null : (model.credentialId ?? null),
      presetId: model.aliasId,
      beforeUpstream: async () => {
        await refuseReservedForDeletion(db, run.orgId);
        if (!spender) await requireAttributableRun({ orgId: run.orgId, runId: run.id });
      },
    }),
  });
  if (!binding) throw invalidRequest(`The llm-proxy serves no '${model.apiShape}' model`);
  return binding;
}

/**
 * What a runner is told of its model: the binding, the settings sent to the provider
 * (`clampToBackingLevel`), and whether the instance lets a loop retry a call and compact its
 * context.
 */
export function loopModelOptions(
  model: Pick<ResolvedModel, "aliased" | "aliasId" | "modelId" | "cost">,
  binding: LoopModelBinding,
  { temperature, reasoning_level: thinkingLevel }: ModelGenerationSettings = {},
) {
  const env = getEnv();
  return {
    model: binding.model,
    modelName: publicModelName(model),
    apiKey: binding.runtimeApiKey,
    ...(model.cost ? {} : { unpriced: true }),
    ...(binding.windowAssumed ? { contextWindowAssumed: true } : {}),
    ...(temperature != null ? { temperature } : {}),
    ...(thinkingLevel != null ? { thinkingLevel } : {}),
    transport: PLATFORM_MODEL_TRANSPORT,
    modelRetry: env.MODEL_RETRY_ENABLED,
    modelCompaction: env.MODEL_COMPACTION_ENABLED,
    modelRequests: binding.authMode === "oauth2" ? binding.requests : { fetch: binding.dispatch },
  } satisfies Partial<PiRunnerOptions>;
}

/** The name a run's readers know its model by: an alias never shows its backing. */
function publicModelName(model: Pick<ResolvedModel, "aliased" | "aliasId" | "modelId">): string {
  return model.aliased ? model.aliasId : model.modelId;
}

/**
 * The refusal of a model whose base URL targets a network range the platform's egress guard
 * refuses (loopback, private, link-local, internal names) and `EGRESS_ALLOW_INTERNAL_HOSTS` does
 * not list its host. Members read it: an aliased model's host is never named, since the alias
 * exists to hide its backing.
 */
function blockedBaseUrl({ baseUrl, aliased }: ResolvedModel) {
  const host = aliased ? null : (URL.parse(baseUrl)?.hostname ?? "(unparseable URL)");
  return invalidRequest(
    host
      ? `The model's base URL targets a blocked network range (host "${host}"). The ` +
          `platform reaches a private or local model endpoint only when ` +
          `EGRESS_ALLOW_INTERNAL_HOSTS lists its host. Add "${host}" to ` +
          `EGRESS_ALLOW_INTERNAL_HOSTS, or point the model at a public endpoint.`
      : `The model's base URL targets a blocked network range. The platform ` +
          `reaches a private or local model endpoint only when ` +
          `EGRESS_ALLOW_INTERNAL_HOSTS lists its host.`,
  );
}
