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
import { getExternalStoreMessages } from "@assistant-ui/react";
import {
  turnMetadataFromMessage,
  type AppstrateTurnMetadata,
} from "@appstrate/core/chat-turn-metadata";

import {
  clientTurnErrorFromMarker,
  clientTurnErrorFromRateLimit,
  problemRequestId,
  refusalCode,
  type ClientTurnError,
} from "../turn-error.ts";
import type { PickerConfig } from "@appstrate/ui/components/model-picker-groups";
import type { ChatCan, ChatOrgHref, ChatTranslate } from "./runtime-context.ts";

/**
 * The ORIGINAL AI-SDK message behind an assistant-ui message. assistant-ui
 * normalizes `ThreadMessage.metadata` to its own shape ({custom, steps, …}) and
 * DROPS unknown keys — so the persisted `appstrate` turn metadata is only
 * reachable on the source message. Falls back to the message itself when no
 * source is bound.
 */
export function sourceMessage(m: unknown): unknown {
  return (getExternalStoreMessages(m as never) as unknown[])[0] ?? m;
}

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
 * Sentences for the refusals a turn can be denied with BEFORE the stream opens.
 * A refused turn is not a model failure — "check the model configuration" would
 * send the user to the wrong screen — so each code gets its own copy. Keyed by
 * the wire code, loosely: a code we have no sentence for degrades to the
 * generic failure rather than rendering a missing i18n key.
 */
const REFUSAL: Record<string, Fixable | { text: string; fix?: undefined }> = {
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
};

interface TurnErrorState {
  text: string;
  retryable: boolean;
  requestId: string | undefined;
  action?: { label: string; href: string };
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
const TURN_ERROR_REASON_KEY: Record<string, string> = {
  // Only a platform release clears it: no reconnection link, and the category
  // (`invalid_request`) already refuses the retry.
  runtime_version_too_old: "turn.error.runtimeVersionTooOld",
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
  if (reason && Object.prototype.hasOwnProperty.call(TURN_ERROR_REASON_KEY, reason)) {
    return { text: t(TURN_ERROR_REASON_KEY[reason]!) };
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

/** Errored outright, or cut by the deadline while failing (see `turnErrorState`). */
export function turnFailed(turn: AppstrateTurnMetadata | null): turn is AppstrateTurnMetadata {
  return (
    turn?.finishReason === "error" ||
    (turn?.finishReason === "deadline" && turn.errorCategory !== undefined)
  );
}

/**
 * `null` when the turn did not fail. Two sources, in order of durability: the
 * persisted provider-neutral category, which survives reload, then the
 * transient assistant-ui error for a failure that never reached a finish chunk.
 *
 * Every path localizes a category — the client never renders provider text. A
 * turn carrying no category degrades to the generic failure rather than to
 * anything provider-shaped.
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
  const turn = turnMetadataFromMessage(sourceMessage(message));
  // A turn cut by the wall-clock ceiling can ALSO have been failing upstream
  // the whole time: `closePiTurn` classifies and persists the cause whatever
  // the finish reason, and reading the category only under `"error"` left the
  // user with "time limit reached" and NOTHING about the 503s or the dead
  // credential behind it.
  //
  // The two sentences COMPOSE rather than replace each other, with no new i18n
  // key: the deadline notice is a REAL persisted text part (`turnNoticeChunks`)
  // rendered in the message body, and this alert sits under it — so the cause
  // is added below the notice, never a second copy of the notice itself.
  //
  // A deadline with NO category adds nothing: nothing failed, and the generic
  // "generation failed" sentence would contradict a notice that says the turn
  // was cut mid-work. Hence the category is required for that branch, while the
  // `"error"` branch degrades a category-less turn to `unknown`.
  if (turnFailed(turn)) {
    return {
      // Optional on the persisted shape (unvalidated JSONB): default it.
      ...classifiedState(
        turn.errorCategory ?? "unknown",
        turn.errorReason,
        t,
        can,
        orgHref,
        membersProvide,
      ),
      // Retry is a property of the CAUSE, not of the ceiling: a deadline turn
      // whose cause was rate limiting is retryable, one whose credential is
      // dead is not. Read the persisted verdict either way.
      retryable: turn.errorRetryable !== false,
      requestId: turn.requestId,
    };
  }

  if (message.status?.type === "incomplete" && message.status.reason === "error") {
    const err = message.status.error;
    // An in-stream failure carries our marker; a turn refused BEFORE the stream
    // opened carries the RFC 9457 body the transport throws verbatim, whose
    // `code` we localize here. A refusal names an action the user must take, so
    // retrying cannot clear it.
    const classified = clientTurnErrorFromMarker(err) ?? clientTurnErrorFromRateLimit(err);
    const requestId = classified?.requestId ?? problemRequestId(err);
    if (classified) {
      return {
        ...classifiedState(classified.category, classified.reason, t, can, orgHref, membersProvide),
        retryable: classified.retryable,
        requestId,
      };
    }
    const code = refusalCode(err);
    const refusal =
      code && Object.prototype.hasOwnProperty.call(REFUSAL, code) ? REFUSAL[code] : undefined;
    if (!refusal) {
      return { text: t("turn.error.unknown"), retryable: true, requestId };
    }
    return {
      ...(refusal.fix
        ? withFix(refusal, t, can, orgHref, membersProvide)
        : { text: t(refusal.text) }),
      retryable: false,
      requestId,
    };
  }

  return null;
}
