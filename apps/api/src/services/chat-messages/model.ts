// SPDX-License-Identifier: Apache-2.0

/**
 * The model that answers a message: the conversation's own, else the assistant's, else the
 * organization's, and what calls it.
 */

import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import {
  ModelGenerationError,
  reconcileModelGenerationSettings,
  resolveModelGenerationSettings,
} from "@appstrate/core/model-generation";
import { isModelSelectable } from "@appstrate/core/model-selectable";
import type { ChatModelResolution } from "@appstrate/core/chat-contract";
import type { UsageRejection } from "@appstrate/core/module";
import type { OrgModelInfo } from "@appstrate/shared-types";
import { CHAT_USABLE_FAMILIES } from "@appstrate/shared-types/chat/chat-families";
import {
  resolvePiChatModelBinding,
  type ResolvedPiChatModelBinding,
} from "@appstrate/runner-pi/model-binding";
import { conflict, invalidRequest } from "../../lib/errors.ts";
import { choosableModel } from "../assistant/settings.ts";
import { loadModel, type ResolvedModel } from "../org-models.ts";
import { inProcessLlmProxy } from "../llm-proxy/call.ts";
import { buildLlmProxyPrincipal } from "../llm-proxy/types.ts";
import { inferenceRouteOf } from "../run-launcher/subscription-run-policy.ts";
import { IN_PROCESS_PLATFORM_ORIGIN } from "../run-launcher/run-transport.ts";
import { enforceSystemProxyAdmission } from "../system-proxy-admission.ts";
import type { MessageClaim } from "./claim.ts";
import type { ConversationModel } from "./conversation.ts";
import { checkUsageAllowed, resolveChatModel } from "./model-access.ts";

/** A model and its settings, as a request, a conversation or an assistant holds them. */
export interface ModelChoice {
  modelId?: string | null;
  generation?: ModelGenerationSettings | null;
}

/** A row of the organization's list, its backing included. */
type ListedModel = OrgModelInfo & Required<{ apiShape: string; modelId: string }>;

const isUsable = (model: OrgModelInfo): model is ListedModel =>
  model.enabled !== false && model.apiShape !== null && CHAT_USABLE_FAMILIES.has(model.apiShape);

/** The listed model `modelId` names, or the default one; a refusal names what to do about it. */
export function pickModel(models: readonly OrgModelInfo[], modelId?: string): ListedModel {
  const usable = models.filter(isUsable);
  if (usable.length === 0 && models.some((m) => m.enabled !== false)) {
    throw invalidRequest(
      "No chat-usable model is configured. Connect an API-key model (Anthropic, OpenAI, Mistral, Google) or a Claude Code subscription in Settings › Organization settings › Models.",
    );
  }
  // Without it a gone-dead org default would be picked and fail deep inside the provider with an
  // opaque error. The picker (`ui/`) renders those rows instead of hiding them.
  const pool = usable.filter(isModelSelectable);
  const chosen = modelId
    ? pool.find((m) => m.id === modelId || m.modelId === modelId)
    : (pool.find((m) => m.is_default) ?? pool[0]);
  if (chosen) return chosen;
  // A dead model is one the person HAS: neither "configure a model" nor "not an enabled model"
  // names the fix. Covers the pinned dead id and the case where every model is dead.
  const dead = modelId
    ? usable.some((m) => m.id === modelId || m.modelId === modelId)
    : usable.length > 0;
  if (dead) {
    throw invalidRequest(
      "The selected model can no longer serve inference: its credential must be reconnected (Settings › Me here › My model keys for your own, Settings › Organization settings › Models for the organization's).",
    );
  }
  throw invalidRequest(
    modelId
      ? `Model "${modelId}" is not an enabled model on this instance.`
      : "No enabled model is configured (Settings › Organization settings › Models).",
  );
}

export interface PickedModel {
  model: ListedModel;
  generation: ModelGenerationSettings;
  /** What the conversation keeps from this message on; absent fields stay as they are. */
  choose: ConversationModel;
  /** The conversation's or the assistant's model, passed over because it serves this person no more. */
  passedOver?: string;
}

/**
 * The model of a message and its settings. A model the request names is refused when it cannot
 * serve; one kept by the conversation or the assistant is passed over for the next in order, and
 * its settings with it.
 */
export function pickMessageModel(
  models: readonly OrgModelInfo[],
  {
    request,
    conversation,
    assistant,
  }: Record<"request" | "conversation" | "assistant", ModelChoice>,
): PickedModel {
  const asked = request.modelId ? pickModel(models, request.modelId) : undefined;
  const choose: PickedModel["choose"] = {
    ...(asked ? { modelId: asked.id } : {}),
    ...(request.generation !== undefined
      ? { generation: request.generation }
      : asked && asked.id !== conversation.modelId
        ? { generation: null }
        : {}),
  };
  const own: ModelChoice = { ...conversation, ...choose };
  const kept = [own, assistant].filter((choice) => choice.modelId);
  const serves = (choice: ModelChoice) =>
    models.find((m) => m.id === choice.modelId && isUsable(m) && isModelSelectable(m));
  const served = kept.find(serves);
  const model = served ? pickModel(models, served.modelId!) : pickModel(models);
  const passed = kept.slice(0, served ? kept.indexOf(served) : undefined).at(0);
  // Settings go with the model they were chosen for.
  const inherited = served === assistant || !assistant.modelId ? assistant.generation : null;
  const settings = !own.modelId
    ? (own.generation ?? inherited)
    : served === own
      ? own.generation
      : inherited;
  return {
    model,
    generation: fittedSettings(model, settings, request.generation !== undefined),
    choose,
    ...(passed ? { passedOver: nameOf(models, passed.modelId!) } : {}),
  };
}

const nameOf = (models: readonly OrgModelInfo[], id: string): string =>
  models.find((m) => m.id === id)?.label ?? id;

/** `settings` as `model` takes them: refused when just asked, dropped when kept from before. */
function fittedSettings(
  model: ListedModel,
  settings: ModelGenerationSettings | null | undefined,
  asked: boolean,
): ModelGenerationSettings {
  if (!asked) return reconcileModelGenerationSettings(settings ?? {}, model.generation);
  try {
    return resolveModelGenerationSettings({
      capabilities: model.generation,
      override: settings ?? {},
    });
  } catch (error) {
    if (error instanceof ModelGenerationError) throw invalidRequest(error.message);
    throw error;
  }
}

/** Refuses a model `userId` cannot have a conversation answered by, and settings it does not take. */
export async function judgeModelChoice(
  orgId: string,
  userId: string,
  { modelId, generation }: ModelChoice,
): Promise<void> {
  if (!modelId) return;
  const model = await choosableModel(orgId, userId, modelId, "model_id");
  if (!isUsable(model)) {
    throw invalidRequest(`Model '${modelId}' cannot answer a conversation`, "model_id");
  }
  if (generation) fittedSettings(model, generation, true);
}

export interface MessageModel {
  binding: ResolvedPiChatModelBinding;
  /** What the message's run records of what serves it. */
  columns: MessageClaim["model"];
  /** The binding the conversation's title is written with: its spend is the conversation's alone. */
  titleBinding: ResolvedPiChatModelBinding;
  /** The credential of a subscription's calls, for the usage row of the title. */
  subscriptionCredentialId: string | null;
}

export type MessageModelOutcome = { rejection: UsageRejection } | { model: MessageModel };

/** What calls the picked model for the message `runId`, once its use is admitted. */
export async function bindMessageModel(
  { model: listed, generation }: PickedModel,
  message: { orgId: string; userId: string; chatSessionId: string; runId: string },
): Promise<MessageModelOutcome> {
  const { orgId, userId, chatSessionId, runId } = message;
  const [resolved, subscription, rejection] = await Promise.all([
    loadModel(orgId, listed.id, userId),
    resolveChatModel(orgId, listed.id, userId),
    checkUsageAllowed({ orgId, presetId: listed.id, sessionId: chatSessionId, userId }),
  ]);
  if (rejection) return { rejection };
  const columns = modelColumns(resolved, subscription, generation);
  const proxied = (
    spender: Pick<Parameters<typeof inProcessLlmProxy>[0], "principal" | "runId" | "chatSessionId">,
  ) =>
    inProcessLlmProxy({
      ...spender,
      payerUserId: columns.payerUserId ?? null,
      runCredentialId: columns.modelCredentialId ?? null,
      presetId: listed.id,
      // Admitted above, once for the message whatever its number of calls.
      beforeUpstream: (bound) =>
        enforceSystemProxyAdmission({
          orgId,
          resolved: bound,
          usageContext: { context: "chat", sessionId: chatSessionId },
        }),
    });
  const bind = (dispatch: typeof fetch) => {
    const resolution = resolvePiChatModelBinding({
      model: listed,
      subscription,
      origin: IN_PROCESS_PLATFORM_ORIGIN,
      dispatch,
    });
    if (resolution.status === "needs-reconnection") {
      throw conflict(
        "needs_reconnection",
        "The selected model's subscription credential expired or was revoked.",
      );
    }
    if (resolution.status !== "ready") {
      throw invalidRequest(`Model family "${listed.apiShape}" is not supported by the chat.`);
    }
    return resolution.binding;
  };
  return {
    model: {
      binding: bind(proxied({ principal: { kind: "run", orgId }, runId, chatSessionId: null })),
      columns,
      titleBinding: bind(
        proxied({
          principal: buildLlmProxyPrincipal({ apiKeyId: undefined, orgId, userId }),
          runId: null,
          chatSessionId,
        }),
      ),
      subscriptionCredentialId:
        subscription.subscription && "model" in subscription
          ? subscription.model.credentialId
          : null,
    },
  };
}

function modelColumns(
  resolved: ResolvedModel | null,
  subscription: ChatModelResolution,
  generation: ModelGenerationSettings,
): MessageClaim["model"] {
  // The list offered it a moment ago: it was switched off or deleted since.
  if (!resolved) throw invalidRequest("The selected model is no longer available.", "modelId");
  const { credentialSource, aliased } = resolved;
  return {
    modelLabel: resolved.label,
    modelSource: credentialSource,
    modelId: resolved.aliasId,
    inferenceRoute: inferenceRouteOf(resolved),
    modelCost: resolved.cost ?? null,
    // An alias hides its backing, its connection included.
    modelCredentialId: aliased ? null : (resolved.credentialId ?? null),
    modelConnectionLabel:
      ("connectionLabel" in subscription ? subscription.connectionLabel : undefined) ?? null,
    payerUserId: resolved.payerUserId ?? null,
    generationConfig: generation,
  };
}
