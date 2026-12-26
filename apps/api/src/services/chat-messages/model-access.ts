// SPDX-License-Identifier: Apache-2.0

/**
 * What a message's model needs of the platform: its credential ({@link resolveServedModel}), the
 * admission of what it spends ({@link checkUsageAllowed}), and the ledger row of a call that belongs
 * to the conversation and to no message, its title's ({@link recordChatUsage}).
 */

import type { UsageRejection } from "@appstrate/core/module";
import { parseTokenUsage, type TokenUsage } from "@appstrate/afps-shared/token-usage";
import type { ModelPayer } from "@appstrate/core/model-payer";
import type { SubscriptionModelRequests } from "@appstrate/runner-pi";
import type { ChatUsageRecord } from "@appstrate/runner-pi/model-binding";
import { getErrorMessage } from "@appstrate/core/errors";
import { recordLlmUsageReliably } from "../llm-usage-retry.ts";
import { resolvePricingStatus } from "../pricing-provenance.ts";
import { cumulativeCostUsd } from "../token-cost.ts";
import { credentialPayer, type BoundModel } from "../org-models.ts";
import { loadCredentialBinding } from "../model-providers/credentials.ts";
import { isOAuthModelProvider } from "../model-providers/registry.ts";
import { subscriptionModelRequests } from "../model-providers/subscription-requests.ts";
import {
  forceRefreshOAuthModelProviderToken,
  resolveOAuthModelProviderToken,
} from "../model-providers/token-resolver.ts";
import { refuseReservedForDeletion } from "../state/runs.ts";
import { callHook, hasHook } from "../../lib/modules/module-loader.ts";
import { ApiError } from "../../lib/errors.ts";
import { logger } from "../../lib/logger.ts";
import { db } from "@appstrate/db/client";

/** What serves a message: a subscription, called directly, or the llm-proxy. */
interface ServedModel {
  /** The connection that serves it, named for the transcript; absent for a built-in or an alias. */
  connectionLabel?: string;
  subscription?: {
    credentialId: string;
    accessToken: string;
    requests: SubscriptionModelRequests;
  };
}

/**
 * What serves a message on `model`; `null` when its subscription must be reconnected. Only a
 * subscription calls its provider directly: everything else goes through the llm-proxy.
 */
export async function resolveServedModel(
  orgId: string,
  model: BoundModel,
): Promise<ServedModel | null> {
  const { credentialId, aliased } = model;
  // An alias hides its backing, and no subscription serves one.
  if (!credentialId || aliased) return {};
  const connectionLabel = (await loadCredentialBinding(orgId, credentialId))?.label;
  if (!isOAuthModelProvider(model.providerId)) return { connectionLabel };

  let accessToken: string;
  try {
    ({ accessToken } = await resolveOAuthModelProviderToken(credentialId, orgId));
  } catch (err) {
    // The refresh found the grant revoked.
    if (err instanceof ApiError && err.status === 410) return null;
    throw err;
  }
  const requests = subscriptionModelRequests({ orgId, credentialId }, model.modelId, {
    read: () => resolveOAuthModelProviderToken(credentialId, orgId),
    refresh: () => forceRefreshOAuthModelProviderToken(credentialId, orgId),
  });
  return { connectionLabel, subscription: { credentialId, accessToken, requests } };
}

/**
 * Insert one `llm_usage` row for a conversation's title, written by a subscription: the llm-proxy
 * meters its own calls. The payer is the credential that served it; the cost, its catalog rates,
 * each model call at its tier (`record.tiers`). A database error is logged and swallowed, as in
 * `recordProxyUsage`.
 *
 * `source: "proxy"`, which the call did not go through: the enum knows a second value alone,
 * `runner`, whose rows are settled when their run ends, and this row is settled at insert.
 */
export async function recordChatUsage(record: ChatUsageRecord): Promise<void> {
  // Floor every count at zero: a negative token count would yield a negative
  // `cost_usd`, which SUBTRACTS from the org's ledger (nothing re-checks the
  // sign downstream). Same guard as the proxy adapters' `tokenCount`.
  const inputTokens = Math.max(0, record.inputTokens);
  const outputTokens = Math.max(0, record.outputTokens);
  const cacheReadTokens =
    record.cacheReadTokens === undefined || record.cacheReadTokens === null
      ? null
      : Math.max(0, record.cacheReadTokens);
  const cacheWriteTokens =
    record.cacheWriteTokens === undefined || record.cacheWriteTokens === null
      ? null
      : Math.max(0, record.cacheWriteTokens);
  // Malformed bands price at base rather than fail a turn that already streamed.
  const { usage: banded, tiersDropped } = parseTokenUsage({ tiers: record.tiers });
  if (tiersDropped) {
    logger.warn("usage: malformed tier bands dropped", {
      orgId: record.orgId,
      presetId: record.presetId,
      seam: "chat",
    });
  }
  const tiers = banded?.tiers;
  // The four buckets as the shared helpers consume them — built once and reused
  // for both the cost and its provenance so the two can never describe
  // different numbers.
  const usage: TokenUsage = {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_input_tokens: cacheReadTokens ?? 0,
    cache_creation_input_tokens: cacheWriteTokens ?? 0,
    ...(tiers?.length ? { tiers } : {}),
  };
  // NOT a "subscription models are free" carve-out: a subscription preset
  // (codex → openai, claude-code → anthropic) resolves its rates through
  // `catalogProviderId`, so `record.cost` is non-null and the turn classifies
  // `priced`. That price is an imputed API-equivalent, deliberately — the org
  // spends its own subscription, and the platform still records what the same
  // consumption would have cost. `unpriced` on such a turn would be a bug, not
  // a truth: it would mark a row the platform CAN price as unpriceable.
  const pricingStatus = resolvePricingStatus({
    orgId: record.orgId,
    model: record.presetId,
    usage,
    cost: record.cost,
    context: { source: "chat", chatSessionId: record.chatSessionId, realModel: record.modelId },
  });
  try {
    const { credentialSource, payerUserId } = record.credentialId
      ? credentialPayer(
          (await loadCredentialBinding(record.orgId, record.credentialId))?.ownerUserId,
        )
      : { credentialSource: null, payerUserId: undefined };
    await recordLlmUsageReliably(
      {
        source: "proxy",
        orgId: record.orgId,
        userId: record.userId,
        chatSessionId: record.chatSessionId,
        model: record.presetId,
        realModel: record.modelId,
        api: record.apiShape,
        credentialId: record.credentialId,
        credentialSource,
        payerUserId: payerUserId ?? null,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        costUsd: cumulativeCostUsd(usage, record.cost),
        pricingStatus,
        durationMs: record.durationMs,
        // Stable across durable retries; the partial unique index makes an
        // uncertain post-commit acknowledgement idempotent.
        requestId: crypto.randomUUID(),
      },
      { onConflict: "proxy-idempotent" },
    );
  } catch (err) {
    logger.error("chat: failed to record llm usage", {
      orgId: record.orgId,
      presetId: record.presetId,
      error: getErrorMessage(err),
    });
  }
}

/**
 * The refusal of a message's use by the module that provides `beforeUsage`, or `null`. Asked once
 * per message, whoever pays: a message runs in the platform's own process, which funds its compute
 * even when it funds no inference, and the module alone decides what that costs.
 */
export async function checkUsageAllowed({
  orgId,
  sessionId,
  credentialSource,
}: {
  orgId: string;
  sessionId: string;
  credentialSource: ModelPayer;
}): Promise<UsageRejection | null> {
  await refuseReservedForDeletion(db, orgId);
  if (!hasHook("beforeUsage")) return null;
  const rejection = await callHook("beforeUsage", {
    orgId,
    context: "chat",
    sessionId,
    credentialSource,
    executionPlane: "platform",
  });
  return rejection ?? null;
}
