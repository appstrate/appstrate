// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { bindExternalStoreMessage } from "@assistant-ui/react";

import {
  providedByMembers,
  refusalState,
  turnErrorState as turnErrorStateOf,
} from "../src/ui/turn-error-state.ts";
import { classifyClientTurnError } from "@appstrate/shared-types/chat/turn-error";
import { convertChatMessage, type ChatThreadMessage } from "../src/ui/chat-thread.ts";
import { assistantEntry, threadOf, turnEndEntry, userEntry } from "./thread-fixture.tsx";

/**
 * Echo the key so a test asserts WHICH sentence was chosen, not its wording. A code this app has no
 * sentence for takes the default it is asked with, as i18next does.
 */
const UNKNOWN_CODES = ["whatever", "invented_later", "toString"];
const t = (key: string, params?: Record<string, string | number>) =>
  UNKNOWN_CODES.some((code) => key === `common:apiError.${code}`)
    ? String(params?.defaultValue)
    : key;

/**
 * `thread`'s last message as `turnErrorState` reads it: the assistant-ui message converted from
 * it, bound to it as the external store binds it, so `turnEndOf` reaches its `turn_end`.
 */
function lastMessage(thread: readonly ChatThreadMessage[]) {
  const source = thread[thread.length - 1]!;
  const message = convertChatMessage(source) as object;
  bindExternalStoreMessage(message as never, source);
  return message as never;
}

/** A reply closed by a `turn_end` carrying `data` (`finish_reason`, `error_*`, `request_id`). */
const turn = (data: Record<string, unknown>) =>
  lastMessage(
    threadOf([userEntry("u1", "hi"), assistantEntry("a1", "…"), turnEndEntry("e1", data)]),
  );

/**
 * The error a send was refused with before any turn started, as the host's request throws it:
 * the problem document's `status`, `code` and `requestId`, read structurally (`turnRefusalOf`).
 */
const problem = (body: { status: number; code?: string; requestId?: string; detail?: string }) =>
  body;

/** A message sent from this page whose send was refused with `error`. */
const failed = (error: unknown) =>
  lastMessage(
    threadOf([], {
      pending: [
        {
          localId: "l1",
          parts: [{ type: "text", content: "x" }],
          after: "0",
          userEntryId: null,
          refusal: error,
        },
      ],
    }),
  );

/** `turnErrorState`'s third argument: the reader's grants. */
const member = () => false;
const manager = () => true;
/** The host's address of an organization page, as `ChatHost.orgHref` answers it. */
const orgHref = (rest: string) => `/o/acme/${rest}`;
const turnErrorState = (
  state: Parameters<typeof turnErrorStateOf>[0],
  translate: Parameters<typeof turnErrorStateOf>[1],
  can: Parameters<typeof turnErrorStateOf>[2],
  membersProvide: Parameters<typeof turnErrorStateOf>[4],
) => turnErrorStateOf(state, translate, can, orgHref, membersProvide);
const BILLING = { label: "turn.error.manageBilling", href: "/o/acme/settings/billing" };
const MODELS = { label: "turn.error.manageModels", href: "/o/acme/settings/models" };
const PERSONAL_MODELS = { label: "turn.error.managePersonalModels", href: "/o/acme/me/models" };
/** Edits model credentials AND reaches the page that lists them. */
const modelAdmin = (p: string) => p === "model-provider-credentials:write" || p === "models:read";
/** May edit a credential but cannot open the organization's models page: no link to a page that refuses them. */
const credentialsOnly = (p: string) => p === "model-provider-credentials:write";

describe("turnErrorState", () => {
  it("is null for a turn that did not fail", () => {
    expect(turnErrorState(turn({ finish_reason: "stop" }), t, member, true)).toBeNull();
    const thread = threadOf([userEntry("u1", "hi"), assistantEntry("a1", "…")], { running: true });
    expect(turnErrorState(lastMessage(thread), t, member, true)).toBeNull();
    expect(turnErrorState(lastMessage(thread.slice(0, 1)), t, member, true)).toBeNull();
  });

  it("localizes the persisted category, which survives reload", () => {
    expect(
      turnErrorState(
        turn({
          finish_reason: "error",
          error_category: "rate_limited",
          error_retryable: true,
          request_id: "req_abc123",
        }),
        t,
        member,
        true,
      ),
    ).toEqual({ text: "turn.error.rateLimited", retryable: true, requestId: "req_abc123" });
  });

  it("degrades a failed turn carrying no category it knows to the generic failure", () => {
    // Nothing unclassified reaches the UI: neither a provider string the step happens to
    // carry nor a category this build has no sentence for.
    for (const data of [
      { finish_reason: "error", error_text: "boom" },
      { finish_reason: "error", error_category: "boom" },
    ]) {
      expect(turnErrorState(turn(data), t, member, true)).toMatchObject({
        text: "turn.error.unknown",
        retryable: true,
      });
    }
  });

  it("surfaces the cause of a deadline turn that was failing all along", () => {
    // The deadline notice is a real persisted text part rendered above this
    // alert, so the user reads BOTH: "this turn hit its time limit" and why it
    // was going nowhere. Retry follows the cause, not the ceiling.
    expect(
      turnErrorState(
        turn({
          finish_reason: "deadline",
          error_category: "upstream_unavailable",
          error_retryable: true,
          request_id: "req_slow1",
        }),
        t,
        member,
        true,
      ),
    ).toEqual({ text: "turn.error.upstreamUnavailable", retryable: true, requestId: "req_slow1" });
  });

  it("takes retryable from the cause on a deadline turn, not from the deadline", () => {
    expect(
      turnErrorState(
        turn({
          finish_reason: "deadline",
          error_category: "credential_unavailable",
          error_retryable: false,
        }),
        t,
        member,
        true,
      ),
    ).toMatchObject({ text: "turn.error.credentialUnavailableMember", retryable: false });
  });

  it("names the required integration that did not start, and offers the retry", () => {
    const failure = turn({
      finish_reason: "error",
      error_category: "unknown",
      error_retryable: true,
      error_integration: "@acme/docs",
    });
    expect(turnErrorState(failure, t, member, true)).toMatchObject({
      text: { sentence: "turn.error.integrationRequired", integration: "@acme/docs" },
      retryable: true,
      assistantPage: true,
    });
  });

  it("names the required integration a send was refused for, and links what fixes it", () => {
    const refused = (status: number, error: object) =>
      turnErrorState(
        failed({
          status,
          code: "whatever",
          errors: [{ field: "integrations.@acme/docs", ...error }],
        }),
        t,
        member,
        true,
      );
    const said = {
      text: { sentence: "turn.error.integrationRequired", integration: "@acme/docs" },
      retryable: true,
      requestId: undefined,
    };
    for (const status of [409, 422]) {
      expect(refused(status, {})).toEqual({ ...said, assistantPage: true });
    }
    const href = "https://app.example.com/connect/start?token=t";
    expect(refused(409, { connect_url: href })).toEqual({
      ...said,
      action: { label: "turn.error.connectIntegration", href, newTab: true },
    });
    // About something else: no sentence with a hole in it.
    expect(refused(409, { field: "skills.@acme/notes" })!.text).toBe("turn.error.unknown");
  });

  it("names the integration an agent could not go on without, never the assistant's page", () => {
    const refused = (error: object) =>
      refusalState(
        { status: 409, errors: [{ field: "integrations.@acme/docs", ...error }] },
        t,
        member,
        orgHref,
        true,
        true,
      );
    const said = {
      text: { sentence: "question.integrationRequired", integration: "@acme/docs" },
      retryable: true,
      requestId: undefined,
    };
    expect(refused({})).toEqual(said);
    for (const code of ["override_connection_unavailable", "override_outranked"]) {
      expect(refused({ code })!.text).toEqual({
        sentence: "question.accountReplaced",
        integration: "@acme/docs",
      });
    }
    const href = "https://app.example.com/connect/start?token=t";
    expect(refused({ connect_url: href })).toEqual({
      ...said,
      action: { label: "turn.error.connectIntegration", href, newTab: true },
    });
  });

  it("says a message is too long as the app does, with no retry: the same one never leaves", () => {
    const refusal = {
      status: 400,
      code: "message_too_large",
      param: "message",
      request_id: "req_1",
    };
    expect(refusalState(refusal, t, manager, orgHref, true)).toMatchObject({
      text: "common:apiError.message_too_large",
      retryable: false,
    });
  });

  it("names a runtime-version refusal without a retry", () => {
    // The provider refused the model for the client version the SDK announces
    // (#2148): only a platform release clears it, so neither a retry nor a
    // reconnection link is offered.
    const refusal =
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"Claude Code 2.1.280 does not support this model","details":{"error_code":"claude_code_version_too_old"}}}';
    const shown = classifyClientTurnError({ message: refusal });
    expect(shown).toEqual({
      category: "invalid_request",
      retryable: false,
      reason: "runtime_version_too_old",
    });
    expect(
      turnErrorState(
        turn({
          finish_reason: "error",
          error_category: shown.category,
          error_retryable: shown.retryable,
          error_reason: shown.reason,
        }),
        t,
        manager,
        true,
      ),
    ).toEqual({
      text: "turn.error.runtimeVersionTooOld",
      retryable: false,
      requestId: undefined,
    });
  });

  it.each([
    ["429: ", "rate_limit_exceeded", true, "turn.error.rateLimited", undefined],
    ["429: ", "insufficient_quota", true, "turn.error.quotaExhausted", "turn.error.manageModels"],
    ["402: ", "no_credit", false, "turn.error.quotaExhausted", "turn.error.manageModels"],
  ])(
    "tells an exhausted quota from a throttle: %s%s",
    (status, code, retryable, text, managerAction) => {
      const shown = classifyClientTurnError({
        message: `${status}${JSON.stringify({ message: "No.", code })}`,
      });
      const failure = turn({
        finish_reason: "error",
        error_category: shown.category,
        error_retryable: shown.retryable,
        error_reason: shown.reason,
      });
      // The retry of a throttle stays: the next turn may be served by another connection.
      const forMember = turnErrorState(failure, t, member, true);
      expect(forMember).toEqual({ text, retryable, requestId: undefined });
      const forManager = turnErrorState(failure, t, manager, true);
      expect(forManager).toMatchObject({ text, retryable });
      expect(forManager?.action?.label).toBe(managerAction);
    },
  );

  it("keeps the category's sentence for a reason it has no sentence for", () => {
    expect(
      turnErrorState(
        turn({
          finish_reason: "error",
          error_category: "invalid_request",
          error_retryable: false,
          error_reason: "something_else",
        }),
        t,
        member,
        true,
      ),
    ).toMatchObject({ text: "turn.error.invalidRequest", retryable: false });
  });

  it("gives a dead model credential a way out instead of a retry", () => {
    // Retrying cannot clear a refused key: whoever may edit the credential gets the link,
    // anyone else an administrator.
    const failure = turn({
      finish_reason: "error",
      error_category: "credential_unavailable",
      error_retryable: false,
    });
    expect(turnErrorState(failure, t, modelAdmin, true)).toMatchObject({
      text: "turn.error.credentialUnavailable",
      retryable: false,
      action: MODELS,
    });
    // "Fix its connection" is not something to tell a reader who cannot: they
    // get a sentence of their own, not that one with an admin tacked on.
    for (const reader of [member, credentialsOnly]) {
      const state = turnErrorState(failure, t, reader, true);
      expect(state).toMatchObject({
        text: "turn.error.credentialUnavailableMember",
        retryable: false,
      });
      expect(state?.action).toBeUndefined();
    }
  });

  it("offers no link to add a personal credential while the organization refuses them", () => {
    // The link leads to a form the server answers 403 to: the sentence stays, the link goes.
    const refusal = failed(problem({ status: 409, code: "model_credential_required" }));
    expect(turnErrorState(refusal, t, manager, true)).toEqual(
      refused("turn.error.modelCredentialRequired", PERSONAL_MODELS),
    );
    expect(turnErrorState(refusal, t, manager, false)).toEqual(
      refused("turn.error.modelCredentialRequiredOrg"),
    );
  });

  it("claims neither the link nor the refusal until the configuration's side is known", () => {
    const refusal = failed(problem({ status: 409, code: "model_credential_required" }));
    expect(turnErrorState(refusal, t, manager, undefined)).toEqual(
      refused("turn.error.modelCredentialRequired"),
    );
  });

  it("shows the request id of a refused send", () => {
    // Every problem document the API answers with carries its request id.
    expect(
      turnErrorState(
        failed(problem({ status: 429, code: "rate_limited", requestId: "req_429" })),
        t,
        member,
        true,
      ),
    ).toMatchObject({ text: "common:apiError.rate_limited", requestId: "req_429" });
    expect(
      turnErrorState(failed(problem({ status: 500, requestId: "req_500" })), t, member, true),
    ).toEqual({ text: "turn.error.unknown", retryable: true, requestId: "req_500" });
    // Only an id's shape is shown.
    expect(
      turnErrorState(failed(problem({ status: 500, requestId: "<b>x</b>" })), t, member, true),
    ).toEqual({ text: "turn.error.unknown", retryable: true, requestId: undefined });
  });

  it("degrades a send refused without a status to the generic failure", () => {
    // A network failure: nothing says what refused it, so a retry may clear it.
    expect(turnErrorState(failed(new TypeError("Failed to fetch")), t, member, true)).toEqual({
      text: "turn.error.unknown",
      retryable: true,
      requestId: undefined,
    });
  });

  it("adds no sentence to a deadline turn that carried no cause", () => {
    // Nothing failed — the turn simply ran out of clock, and the notice already
    // says so. A generic "generation failed" here would contradict it and read
    // as a second, different verdict on the same turn.
    expect(turnErrorState(turn({ finish_reason: "deadline" }), t, member, true)).toBeNull();
  });

  // None is the model's own rate limit: this server refused, before any model was asked.
  it.each([
    [429, "rate_limited"],
    [429, "chat_capacity"],
    [429, "org_run_concurrency_exceeded"],
    [409, "chat_head_moved"],
    [404, "agent_not_active"],
    [503, "run_capacity_starting"],
  ])("reads a %i %s by the app's own sentence, with a retry", (status, code) => {
    expect(turnErrorState(failed(problem({ status, code })), t, manager, true)).toEqual({
      text: `common:apiError.${code}`,
      retryable: true,
      requestId: undefined,
    });
  });

  it("gives the app's sentence the detail it may quote, and the field it blames", () => {
    const said = (key: string, params?: object) => `${key} ${JSON.stringify(params)}`;
    const refusal = { status: 422, code: "dependency_unresolved", message: "No version 2." };
    expect(turnErrorState(failed(refusal), said, member, true)!.text).toStartWith(
      'common:apiError.dependency_unresolved {"message":"No version 2.","context":"nofield"',
    );
    const blamed = {
      status: 400,
      code: "invalid_request",
      message: "Too long.",
      param: "input.note",
    };
    expect(turnErrorState(failed(blamed), said, member, true)!.text).toStartWith(
      'common:apiError.invalid_request {"message":"Too long.","field":"note","defaultValue"',
    );
  });

  /** A refusal as rendered: no retry, no request id. */
  const refused = (text: string, action?: typeof BILLING) => ({
    text,
    retryable: false,
    requestId: undefined,
    ...(action && { action }),
  });

  it.each([
    ["quota_exceeded", "turn.error.quotaExceeded"],
    ["subscription_blocked", "turn.error.subscriptionBlocked"],
  ])("%s links a billing manager to billing, and sends anyone else to them", (code, text) => {
    const refusal = failed(problem({ status: 402, code, detail: "org 1" }));
    expect(turnErrorState(refusal, t, manager, true)).toEqual(refused(text, BILLING));
    expect(turnErrorState(refusal, t, member, true)).toEqual(
      refused(`${text} turn.error.contactAdmin`),
    );
  });

  it("keeps the message of a send no model could answer: the fix opens beside it, the retry stays", () => {
    const refusal = failed(problem({ status: 409, code: "no_enabled_model" }));
    const resendable = { retryable: true, requestId: undefined };
    expect(turnErrorState(refusal, t, modelAdmin, undefined)).toEqual({
      ...resendable,
      text: "turn.error.noEnabledModel",
      action: { ...MODELS, newTab: true },
    });
    for (const reader of [member, credentialsOnly]) {
      expect(turnErrorState(refusal, t, reader, undefined)).toEqual({
        ...resendable,
        text: "turn.error.noEnabledModelMember",
      });
    }
  });

  describe("a revoked subscription, the organization's or the caller's own", () => {
    // The refusal does not say whose subscription died.
    const reconnect = failed(problem({ status: 409, code: "needs_reconnection" }));
    const connectOnly = (p: string) => p === "model-provider-credentials:connect";

    it("links whoever manages the organization's credentials to its models page, which lists both", () => {
      expect(turnErrorState(reconnect, t, modelAdmin, true)).toEqual(
        refused("turn.error.needsReconnection", MODELS),
      );
      // The configuration's side gates personal connections only: it does not withdraw this link.
      expect(turnErrorState(reconnect, t, modelAdmin, false)).toEqual(
        refused("turn.error.needsReconnection", MODELS),
      );
      expect(turnErrorState(reconnect, t, modelAdmin, undefined)).toEqual(
        refused("turn.error.needsReconnection", MODELS),
      );
    });

    it("links a member to their own credentials, and says an organization one is an administrator's to reconnect", () => {
      expect(turnErrorState(reconnect, t, connectOnly, true)).toEqual(
        refused("turn.error.needsReconnectionOwn", PERSONAL_MODELS),
      );
      // Editing credentials without reaching the organization page falls back the same way.
      expect(
        turnErrorState(reconnect, t, (p) => credentialsOnly(p) || connectOnly(p), true),
      ).toEqual(refused("turn.error.needsReconnectionOwn", PERSONAL_MODELS));
    });

    it("sends a member to an administrator where no personal credential can serve", () => {
      // Personal credentials refused: the dead subscription is not one the member can fix.
      expect(turnErrorState(reconnect, t, connectOnly, false)).toEqual(
        refused("turn.error.needsReconnectionMember"),
      );
      // Billing rights reconnect nothing.
      expect(turnErrorState(reconnect, t, (p) => p === "billing:manage", true)).toEqual(
        refused("turn.error.needsReconnectionMember"),
      );
    });

    it("claims no link while the configuration's side is unknown", () => {
      expect(turnErrorState(reconnect, t, connectOnly, undefined)).toEqual(
        refused("turn.error.needsReconnectionOwn"),
      );
    });
  });

  it("names an organization being deleted, with no retry", () => {
    // The 409 of a send once the org's deletion is reserved.
    const deleting = failed(problem({ status: 409, code: "org_deleting" }));
    expect(turnErrorState(deleting, t, manager, true)).toEqual(refused("turn.error.orgDeleting"));
  });

  it("degrades a refusal code it has no sentence for to the generic failure", () => {
    // A server-side code added after this build must not render a missing key.
    expect(
      turnErrorState(failed(problem({ status: 402, code: "invented_later" })), t, manager, true),
    ).toEqual({
      text: "turn.error.unknown",
      retryable: true,
      requestId: undefined,
    });
    // Nor may a code that happens to name an Object.prototype member.
    expect(
      turnErrorState(failed(problem({ status: 402, code: "toString" })), t, manager, true),
    ).toMatchObject({ text: "turn.error.unknown", retryable: true });
  });

  it("lets the status decide, not the code — a known code off a 500 is not a refusal", () => {
    // The guard in `refusalCode` is only observable here: a code that IS in the
    // copy table, arriving with a status that does not mean "you must act". A
    // module failing closed describes an internal fault, so it must not borrow
    // a refusal's sentence — and must keep its Retry, since retrying may work.
    expect(
      turnErrorState(
        failed(
          problem({
            status: 500,
            code: "quota_exceeded",
            detail: 'relation "x" does not exist',
          }),
        ),
        t,
        manager,
        true,
      ),
    ).toEqual({
      text: "turn.error.unknown",
      retryable: true,
      requestId: undefined,
    });
  });
});

describe("providedByMembers", () => {
  const configs = [
    { id: "cfg_open", provided_by: "members" as const },
    { id: "cfg_closed", provided_by: "organization" as const },
  ];

  it("reads the side of the failed model's own configuration, not of any configuration", () => {
    expect(providedByMembers(configs, { config_id: "cfg_open" })).toBe(true);
    expect(providedByMembers(configs, { config_id: "cfg_closed" })).toBe(false);
  });

  it("refuses a model outside every configuration (a built-in, an alias)", () => {
    expect(providedByMembers(configs, { config_id: null })).toBe(false);
    expect(providedByMembers(configs, {})).toBe(false);
  });

  it("claims nothing until the configurations and the model are known", () => {
    expect(providedByMembers(undefined, { config_id: "cfg_open" })).toBeUndefined();
    expect(providedByMembers(configs, undefined)).toBeUndefined();
  });
});
