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
 * `resendable`: the same message goes through once the fix is applied, so the link opens beside the
 * conversation, which alone holds the refused message, and the retry stays.
 */
interface Fixable {
  text: string;
  memberText?: string;
  orgProvidedText?: string;
  fix: keyof typeof FIX;
  otherwise?: Fixable;
  resendable?: true;
}

const DEAD_CREDENTIAL: Fixable = {
  text: "turn.error.credentialUnavailable",
  memberText: "turn.error.credentialUnavailableMember",
  fix: "models",
};

/**
 * Sentences for the refusals a turn can be denied with BEFORE it starts.
 * A refused turn is not a model failure — "check the model configuration" would
 * send the user to the wrong screen — so a code gets its own copy where the chat
 * offers a fix or no retry. Any other says what it does in the whole app
 * (`common:apiError.<code>`), or the generic failure when it has no sentence.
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
  no_enabled_model: {
    text: "turn.error.noEnabledModel",
    memberText: "turn.error.noEnabledModelMember",
    fix: "models",
    resendable: true,
  },
  org_deleting: { text: "turn.error.orgDeleting" },
  chat_turn_scope_changed: { text: "turn.error.scopeChanged" },
  chat_turn_in_flight: { text: "turn.error.turnInFlight" },
  message_too_large: { text: "common:apiError.message_too_large" },
  run_already_answered: { text: "common:apiError.run_already_answered" },
  run_not_awaiting_answer: { text: "common:apiError.run_not_awaiting_answer" },
  model_credential_required: {
    text: "turn.error.modelCredentialRequired",
    orgProvidedText: "turn.error.modelCredentialRequiredOrg",
    fix: "personalModels",
  },
  agent_launch_not_held: { text: "turn.error.agentLaunchNotHeld", assistantPage: true },
};

const INTEGRATION_FIELD = "integrations.";
/** A refusal, whatever its code, for want of an integration the assistant requires. */
const integrationRefusalSchema = z.object({
  errors: z.tuple(
    [
      z.object({
        field: z.string().startsWith(INTEGRATION_FIELD),
        code: z.string().optional(),
        connect_url: z.url().optional(),
      }),
    ],
    z.unknown(),
  ),
});

/** The account the agent used is gone, or no longer allowed. */
const ACCOUNT_REPLACED: ReadonlySet<string | undefined> = new Set([
  "override_connection_unavailable",
  "override_outranked",
]);

/**
 * What a required integration that could not start says: the link that connects it, else the page of
 * the assistant that requires it. An agent's is not the reader's to set up: `agentSentence` says it.
 */
function missingIntegration(
  integration: string,
  connectUrl: string | undefined,
  t: ChatTranslate,
  agentSentence?: string,
): Pick<TurnErrorState, "text" | "action" | "assistantPage"> {
  const sentence = agentSentence ?? "turn.error.integrationRequired";
  return {
    text: { sentence, integration },
    ...(connectUrl && {
      action: { label: t("turn.error.connectIntegration"), href: connectUrl, newTab: true },
    }),
    ...(!connectUrl && !agentSentence && { assistantPage: true }),
  };
}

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
  /** `newTab`: a page the conversation stays open beside. */
  action?: { label: string; href: string; newTab?: true };
  /** The assistant's page fixes it: the host's own link to it (`ChatHost.assistantSettings`). */
  assistantPage?: true;
}

function withFix(
  { text, memberText, orgProvidedText, fix, otherwise, resendable }: Fixable,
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
  if (permitted) {
    const action = {
      label: t(label),
      href: orgHref(rest),
      ...(resendable && { newTab: resendable }),
    };
    return { text: t(text), action };
  }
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

/** What the app says of the refusal `err`; the generic failure for an internal fault, or a code it does not know. */
function sentenceOf(err: unknown, t: ChatTranslate): string {
  const { status, code, message = "", param } = turnRefusalOf(err) ?? {};
  const generic = t("turn.error.unknown");
  if (!code || status === 500) return generic;
  // As the app words it: a launch's `input.` is wire, and some sentences have a form with no field.
  const field = param?.replace(/^input\./, "");
  const blamed: Record<string, string> = field ? { field } : { context: "nofield" };
  return t(`common:apiError.${code}`, { message, ...blamed, defaultValue: generic });
}

/**
 * Whether the send refused with `err` can leave again as it was. A refusal that names an action the
 * person must take is cleared by it alone, unless it is taken beside the conversation.
 */
export function offersRetry(err: unknown): boolean {
  if (integrationRefusalSchema.safeParse(err).success) return true;
  const refusal = ownOf(REFUSAL, refusalCode(err));
  return !refusal || (refusal.fix ? !!refusal.resendable : !!refusal.assistantPage);
}

/** What a send the server refused, or never answered, says. `ofAgent`: it answered an agent. */
export function refusalState(
  err: unknown,
  t: ChatTranslate,
  can: ChatCan,
  orgHref: ChatOrgHref,
  membersProvide: boolean | undefined,
  ofAgent?: boolean,
): TurnErrorState {
  const known = { requestId: problemRequestId(err), retryable: offersRetry(err) };
  const { data } = integrationRefusalSchema.safeParse(err);
  if (data) {
    const [{ field, code, connect_url }] = data.errors;
    const ofItsAgent = ACCOUNT_REPLACED.has(code)
      ? "question.accountReplaced"
      : "question.integrationRequired";
    return {
      ...missingIntegration(
        field.slice(INTEGRATION_FIELD.length),
        connect_url,
        t,
        ofAgent ? ofItsAgent : undefined,
      ),
      ...known,
    };
  }
  const refusal = ownOf(REFUSAL, refusalCode(err));
  if (!refusal) return { text: sentenceOf(err, t), ...known };
  if (refusal.fix) return { ...withFix(refusal, t, can, orgHref, membersProvide), ...known };
  const { text, assistantPage } = refusal;
  return { text: t(text), ...(assistantPage && { assistantPage }), ...known };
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
        ? missingIntegration(turn.errorIntegration, undefined, t)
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
