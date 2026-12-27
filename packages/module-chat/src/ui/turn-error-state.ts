// SPDX-License-Identifier: Apache-2.0

/**
 * What a failed turn says — derived from the message alone, no React.
 *
 * Split out of `MessageError` ON PURPOSE. That component reads its data through
 * `useAuiState`, whose selector IS `useSyncExternalStore`'s `getSnapshot`: its
 * return value is compared to the previous snapshot with `Object.is` after
 * every commit, so a fresh object literal never compares equal and React
 * re-renders forever — the page then dies with "Maximum update depth exceeded",
 * which is what used to happen on EVERY errored turn.
 *
 * Keeping the derivation here leaves the selector as `(s) => s.message`, a
 * plain field read with nowhere for that shape to come back, and makes the
 * mapping testable without mounting assistant-ui.
 */

import type { AssistantState } from "@assistant-ui/react";
import { z } from "zod";

import {
  clientTurnErrorFromRateLimit,
  problemRequestId,
  refusalCode,
  turnRefusalOf,
  type ClientTurnError,
} from "@appstrate/shared-types/chat/turn-error";
import type { PickerConfig } from "@appstrate/ui/components/model-picker-groups";
import type { ChatCan, ChatOrgHref, ChatTranslate } from "./runtime-context.ts";
import { turnEndOf } from "./chat-thread.ts";
import { turnFailed } from "./turn-end.ts";

const TURN_ERROR_KEY = {
  credential_unavailable: "turn.error.credentialUnavailable",
  rate_limited: "turn.error.rateLimited",
  upstream_unavailable: "turn.error.upstreamUnavailable",
  invalid_request: "turn.error.invalidRequest",
  unknown: "turn.error.unknown",
} as const;

/**
 * Where an administrator fixes a failure. The link needs EVERY permission: the
 * fix's and the page's. The page is named by its organization-frame `rest`; the host
 * owns the address (`ChatHost.orgHref`), the module never builds a path.
 */
const FIX = {
  billing: {
    permissions: ["billing:manage"],
    label: "turn.error.manageBilling",
    rest: "settings/billing",
  },
  models: {
    permissions: ["model-provider-credentials:write", "models:read"],
    label: "turn.error.manageModels",
    rest: "settings/models",
  },
  personalModels: {
    permissions: ["model-provider-credentials:connect"],
    label: "turn.error.managePersonalModels",
    rest: "me/models",
  },
} as const;

/**
 * `memberText`: the whole sentence for a reader who cannot apply the fix `text` asks for.
 * `orgProvidedText`: the whole sentence when the failed model's configuration is provided by the
 * organization: a personal connection would serve nothing there, so the `personalModels` fix is
 * withdrawn altogether.
 * `otherwise`: what a reader lacking this fix's permissions is offered instead.
 */
interface Fixable {
  text: string;
  memberText?: string;
  orgProvidedText?: string;
  fix: keyof typeof FIX;
  otherwise?: Fixable;
}

const DEAD_CREDENTIAL: Fixable = {
  text: "turn.error.credentialUnavailable",
  memberText: "turn.error.credentialUnavailableMember",
  fix: "models",
};

/**
 * Sentences for the refusals a turn can be denied with BEFORE it starts.
 * A refused turn is not a model failure — "check the model configuration" would
 * send the user to the wrong screen — so each code gets its own copy. Keyed by
 * the wire code, loosely: a code we have no sentence for degrades to the
 * generic failure rather than rendering a missing i18n key.
 */
const REFUSAL: Record<string, Fixable | { text: string; fix?: undefined; assistantPage?: true }> = {
  quota_exceeded: { text: "turn.error.quotaExceeded", fix: "billing" },
  subscription_blocked: { text: "turn.error.subscriptionBlocked", fix: "billing" },
  // The dead subscription is the organization's or the caller's own, and the
  // refusal does not say which. The organization's models page lists both for
  // whoever manages its credentials; anyone else can reconnect only their own.
  needs_reconnection: {
    text: "turn.error.needsReconnection",
    fix: "models",
    otherwise: {
      text: "turn.error.needsReconnectionOwn",
      memberText: "turn.error.needsReconnectionMember",
      orgProvidedText: "turn.error.needsReconnectionMember",
      fix: "personalModels",
    },
  },
  org_deleting: { text: "turn.error.orgDeleting" },
  chat_turn_scope_changed: { text: "turn.error.scopeChanged" },
  chat_turn_in_flight: { text: "turn.error.turnInFlight" },
  model_credential_required: {
    text: "turn.error.modelCredentialRequired",
    orgProvidedText: "turn.error.modelCredentialRequiredOrg",
    fix: "personalModels",
  },
  agent_launch_not_held: { text: "turn.error.agentLaunchNotHeld", assistantPage: true },
};

/** The refusals for want of an integration the assistant requires, when they name it. */
const INTEGRATION_REFUSAL: Record<string, string> = {
  missing_integration_connection: "turn.error.integrationRequired",
  // Connecting an account fixes neither.
  sandbox_backend_missing: "turn.error.integrationUnusable",
  dependency_unresolved: "turn.error.integrationUnusable",
};

const INTEGRATION_FIELD = "integrations.";
const integrationErrorSchema = z.object({
  errors: z.tuple(
    [
      z.object({
        field: z.string().startsWith(INTEGRATION_FIELD),
        connect_url: z.url().optional(),
      }),
    ],
    z.unknown(),
  ),
});

/** What a send refused for an integration says, and the link that connects it when the refusal has one. */
function refusedIntegration(
  err: unknown,
): { text: IntegrationText; connectUrl: string | undefined } | undefined {
  const sentence = ownOf(INTEGRATION_REFUSAL, refusalCode(err));
  const { data } = integrationErrorSchema.safeParse(err);
  if (!sentence || !data) return undefined;
  const [{ field, connect_url: connectUrl }] = data.errors;
  return { text: { sentence, integration: field.slice(INTEGRATION_FIELD.length) }, connectUrl };
}

/** Refusals that sending again can clear, whatever their status: their own sentence, and the retry. */
const RETRYABLE_REFUSAL: Record<string, string> = {
  chat_capacity: "common:apiError.chat_capacity",
  chat_head_moved: "common:apiError.chat_head_moved",
};

const ownOf = <T>(sentences: Record<string, T>, code: string | undefined): T | undefined =>
  code && Object.prototype.hasOwnProperty.call(sentences, code) ? sentences[code] : undefined;

/** A sentence (its key) about an integration (its id), worded where its display name is read. */
export interface IntegrationText {
  sentence: string;
  integration: string;
}

export interface TurnErrorState {
  text: string | IntegrationText;
  retryable: boolean;
  requestId: string | undefined;
  /** `newTab`: a page outside the dashboard, which the conversation stays open beside. */
  action?: { label: string; href: string; newTab?: true };
  /** The assistant's page fixes it: the host's own link to it (`ChatHost.assistantSettings`). */
  assistantPage?: true;
}

function withFix(
  { text, memberText, orgProvidedText, fix, otherwise }: Fixable,
  t: ChatTranslate,
  can: ChatCan,
  orgHref: ChatOrgHref,
  membersProvide: boolean | undefined,
): Pick<TurnErrorState, "text" | "action"> {
  const { permissions, label, rest } = FIX[fix];
  const permitted = permissions.every((permission) => can(permission));
  if (!permitted && otherwise) return withFix(otherwise, t, can, orgHref, membersProvide);
  // Until the configuration's side is known, neither the link nor the refusal is claimed.
  if (fix === "personalModels" && membersProvide === undefined) return { text: t(text) };
  // The organization provides the configuration: a personal connection would be refused
  // (`model_config_provided_by_organization`), so only the sentence is shown.
  if (fix === "personalModels" && !membersProvide)
    return {
      text: orgProvidedText ? t(orgProvidedText) : `${t(text)} ${t("turn.error.contactAdmin")}`,
    };
  if (permitted) return { text: t(text), action: { label: t(label), href: orgHref(rest) } };
  return { text: memberText ? t(memberText) : `${t(text)} ${t("turn.error.contactAdmin")}` };
}

/**
 * Sentences for the structured reasons a failure can name, read before the
 * category's own sentence. Keyed loosely: the persisted value is unvalidated
 * JSONB, and a reason with no sentence here falls back to the category's.
 */
const TURN_ERROR_REASON: Record<string, Fixable | { text: string; fix?: undefined }> = {
  // Only a platform release clears it: no reconnection link, and the category
  // (`invalid_request`) already refuses the retry.
  runtime_version_too_old: { text: "turn.error.runtimeVersionTooOld" },
  // The next message may be served by another connection, whoever sends it: no administrator is
  // asked for. Whether a retry is offered stays the category's.
  quota_exhausted: {
    text: "turn.error.quotaExhausted",
    memberText: "turn.error.quotaExhausted",
    fix: "models",
  },
};

/** A dead credential cannot be retried: it names where it is fixed instead. */
function classifiedState(
  category: ClientTurnError["category"],
  reason: string | undefined,
  t: ChatTranslate,
  can: ChatCan,
  orgHref: ChatOrgHref,
  membersProvide: boolean | undefined,
): Pick<TurnErrorState, "text" | "action"> {
  if (reason && Object.prototype.hasOwnProperty.call(TURN_ERROR_REASON, reason)) {
    const known = TURN_ERROR_REASON[reason]!;
    return known.fix ? withFix(known, t, can, orgHref, membersProvide) : { text: t(known.text) };
  }
  return category === "credential_unavailable"
    ? withFix(DEAD_CREDENTIAL, t, can, orgHref, membersProvide)
    : { text: t(TURN_ERROR_KEY[category]) };
}

/**
 * Whether each member provides the connection of the failed model's configuration: the link to
 * add one's own leads somewhere only then. `undefined` while the configurations or the model are
 * not known; `false` for a model outside every configuration (a built-in, an alias).
 */
export function providedByMembers(
  configs: readonly Pick<PickerConfig, "id" | "provided_by">[] | undefined,
  model: { config_id?: string | null } | undefined,
): boolean | undefined {
  if (!configs || !model) return undefined;
  const config = configs.find((candidate) => candidate.id === model.config_id);
  return config?.provided_by === "members";
}

/** What a send the server refused, or never answered, says. */
export function refusalState(
  err: unknown,
  t: ChatTranslate,
  can: ChatCan,
  orgHref: ChatOrgHref,
  membersProvide: boolean | undefined,
): TurnErrorState {
  const requestId = problemRequestId(err);
  const retryable = ownOf(RETRYABLE_REFUSAL, turnRefusalOf(err)?.code);
  if (retryable) return { text: t(retryable), retryable: true, requestId };
  const classified = clientTurnErrorFromRateLimit(err);
  if (classified) {
    return {
      ...classifiedState(classified.category, classified.reason, t, can, orgHref, membersProvide),
      retryable: classified.retryable,
      requestId: classified.requestId ?? requestId,
    };
  }
  // A refusal names an action the user must take: retrying clears it only after the one that is
  // taken beside the conversation.
  const refused = refusedIntegration(err);
  if (refused) {
    const { text, connectUrl } = refused;
    return {
      text,
      ...(connectUrl
        ? { action: { label: t("turn.error.connectIntegration"), href: connectUrl, newTab: true } }
        : { assistantPage: true }),
      retryable: true,
      requestId,
    };
  }
  const refusal = ownOf(REFUSAL, refusalCode(err));
  if (!refusal) return { text: t("turn.error.unknown"), retryable: true, requestId };
  if (refusal.fix) {
    const fixed = withFix(refusal, t, can, orgHref, membersProvide);
    return { ...fixed, retryable: false, requestId };
  }
  const { text, assistantPage } = refusal;
  return {
    text: t(text),
    ...(assistantPage && { assistantPage }),
    retryable: assistantPage === true,
    requestId,
  };
}

/**
 * `null` when the turn did not fail. Two sources: the turn's `turn_end` step, which carries the
 * provider-neutral category and survives reload, then the error a send was refused with before
 * any turn started (an RFC 9457 body, its `code` localized here).
 *
 * Every path localizes a category — the client never renders provider text. A turn carrying no
 * category degrades to the generic failure rather than to anything provider-shaped.
 */
export function turnErrorState(
  message: AssistantState["message"],
  t: ChatTranslate,
  can: ChatCan,
  orgHref: ChatOrgHref,
  // Whether each member provides the failed model's configuration (`providedByMembers`),
  // `undefined` until it is known.
  membersProvide: boolean | undefined,
): TurnErrorState | null {
  const turn = turnEndOf(message);
  // A deadline with a category composes with the deadline notice drawn above it; a deadline
  // with none adds nothing: nothing failed (`turnFailed`).
  if (turnFailed(turn)) {
    return {
      ...(turn.errorIntegration
        ? {
            text: {
              sentence: "turn.error.integrationNotStarted",
              integration: turn.errorIntegration,
            },
            assistantPage: true,
          }
        : classifiedState(
            turn.errorCategory ?? "unknown",
            turn.errorReason,
            t,
            can,
            orgHref,
            membersProvide,
          )),
      // Retry is a property of the cause, not of the ceiling.
      retryable: turn.errorRetryable !== false,
      requestId: turn.requestId,
    };
  }

  if (message.status?.type === "incomplete" && message.status.reason === "error") {
    const err = message.status.error;
    return err === undefined ? null : refusalState(err, t, can, orgHref, membersProvide);
  }

  return null;
}
