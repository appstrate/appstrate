// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";

import {
  providedByMembers,
  turnErrorState as turnErrorStateOf,
} from "../src/ui/turn-error-state.ts";
import {
  classifyClientTurnError,
  clientTurnErrorForCategory,
  clientTurnErrorFromMarker,
  clientTurnErrorMarker,
} from "../src/turn-error.ts";

/** Echo the key so a test asserts WHICH sentence was chosen, not its wording. */
const t = (key: string) => key;

/**
 * `turnErrorState` reads an assistant-ui message. A message with no bound
 * source message falls back to itself, so a plain literal reaches the persisted
 * path — provided it carries what `turnMetadataFromMessage` requires to accept
 * the envelope at all: `metadata.appstrate.turn` with the three step counters.
 * `turn()` supplies those so each test states only the error fields it is about.
 */
const message = (m: Record<string, unknown>) => m as never;

const turn = (fields: Record<string, unknown>) => ({
  metadata: {
    appstrate: {
      turn: { stepCount: 1, maxSteps: 30, maxStepsReached: false, ...fields },
    },
  },
});

/**
 * `message.status.error` as assistant-ui actually stores it: the AI-SDK runtime
 * normalizes the thrown error with `toChatError` (`@assistant-ui/ai-sdk`, not
 * exported) into `{ code, message }`. Mirrored here rather than imported; the
 * `code` does not matter here, `turn-error-runtime.test.tsx` drives the real one.
 */
const assistantError = (message: string) => ({ code: "unknown", message });

/** A pre-stream refusal: the transport throws the problem+json body verbatim. */
const problem = (body: Record<string, unknown>) => assistantError(JSON.stringify(body));

const failed = (error: unknown) =>
  message({ status: { type: "incomplete", reason: "error", error } });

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
    expect(turnErrorState(message({ status: { type: "complete" } }), t, member, true)).toBeNull();
    expect(turnErrorState(message({}), t, member, true)).toBeNull();
  });

  it("localizes the persisted category, which survives reload", () => {
    expect(
      turnErrorState(
        message(
          turn({
            finishReason: "error",
            errorCategory: "rate_limited",
            errorRetryable: true,
            requestId: "req_abc123",
          }),
        ),
        t,
        member,
        true,
      ),
    ).toEqual({ text: "turn.error.rateLimited", retryable: true, requestId: "req_abc123" });
  });

  it("degrades a legacy category-less turn to the generic failure", () => {
    // Turns persisted before the category existed carried the provider's own
    // string. It is no longer read, so nothing unclassified reaches the UI.
    expect(
      turnErrorState(message(turn({ finishReason: "error", errorText: "boom" })), t, member, true),
    ).toMatchObject({ text: "turn.error.unknown" });
  });

  it("surfaces the cause of a deadline turn that was failing all along", () => {
    // The deadline notice is a real persisted text part rendered above this
    // alert, so the user reads BOTH: "this turn hit its time limit" and why it
    // was going nowhere. Retry follows the cause, not the ceiling.
    expect(
      turnErrorState(
        message(
          turn({
            finishReason: "deadline",
            errorCategory: "upstream_unavailable",
            errorRetryable: true,
            requestId: "req_slow1",
          }),
        ),
        t,
        member,
        true,
      ),
    ).toEqual({ text: "turn.error.upstreamUnavailable", retryable: true, requestId: "req_slow1" });
  });

  it("takes retryable from the cause on a deadline turn, not from the deadline", () => {
    expect(
      turnErrorState(
        message(
          turn({
            finishReason: "deadline",
            errorCategory: "credential_unavailable",
            errorRetryable: false,
          }),
        ),
        t,
        member,
        true,
      ),
    ).toMatchObject({ text: "turn.error.credentialUnavailableMember", retryable: false });
  });

  it("names a runtime-version refusal the same way, live or reloaded, without a retry", () => {
    // The provider refused the model for the client version the SDK announces
    // (#2148): only a platform release clears it, so neither a retry nor a
    // reconnection link is offered, whichever path the turn is read through.
    const refusal =
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"Claude Code 2.1.280 does not support this model","details":{"error_code":"claude_code_version_too_old"}}}';
    const shown = classifyClientTurnError({ message: refusal });
    expect(shown).toEqual({
      category: "invalid_request",
      retryable: false,
      reason: "runtime_version_too_old",
    });
    expect(clientTurnErrorFromMarker(clientTurnErrorMarker(shown))).toEqual(shown);
    const expected = {
      text: "turn.error.runtimeVersionTooOld",
      retryable: false,
      requestId: undefined,
    };
    expect(
      turnErrorState(
        message(
          turn({
            finishReason: "error",
            errorCategory: "invalid_request",
            errorRetryable: false,
            errorReason: "runtime_version_too_old",
          }),
        ),
        t,
        manager,
        true,
      ),
    ).toEqual(expected);
    expect(
      turnErrorState(failed(assistantError(clientTurnErrorMarker(shown))), t, manager, true),
    ).toEqual(expected);
  });

  it("keeps the category's sentence for a reason it has no sentence for", () => {
    expect(
      turnErrorState(
        message(
          turn({
            finishReason: "error",
            errorCategory: "invalid_request",
            errorRetryable: false,
            errorReason: "something_else",
          }),
        ),
        t,
        member,
        true,
      ),
    ).toMatchObject({ text: "turn.error.invalidRequest", retryable: false });
    const marker = clientTurnErrorFromMarker(
      "appstrate:chat-turn-error:invalid_request+something_else:req_abc123",
    );
    expect(marker).toEqual({
      category: "invalid_request",
      retryable: false,
      requestId: "req_abc123",
    });
  });

  it("gives a dead model credential a way out instead of a retry", () => {
    // Retrying cannot clear a refused key, live (marker) or reloaded (metadata):
    // whoever may edit the credential gets the link, anyone else an administrator.
    const persisted = message(
      turn({
        finishReason: "error",
        errorCategory: "credential_unavailable",
        errorRetryable: false,
      }),
    );
    const live = failed(assistantError("appstrate:chat-turn-error:credential_unavailable"));
    for (const failure of [persisted, live]) {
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

  it("shows the request id of a live failure, from the marker or the refused request", () => {
    expect(
      turnErrorState(
        failed(assistantError("appstrate:chat-turn-error:upstream_unavailable:req_turn1")),
        t,
        member,
        true,
      ),
    ).toEqual({ text: "turn.error.upstreamUnavailable", retryable: true, requestId: "req_turn1" });
    // Every problem document the API answers with carries its request id.
    expect(
      turnErrorState(
        failed(problem({ status: 429, code: "rate_limited", request_id: "req_429" })),
        t,
        member,
        true,
      ),
    ).toMatchObject({ text: "turn.error.rateLimited", requestId: "req_429" });
    expect(
      turnErrorState(failed(problem({ status: 500, request_id: "req_500" })), t, member, true),
    ).toEqual({ text: "turn.error.unknown", retryable: true, requestId: "req_500" });
  });

  it("adds no sentence to a deadline turn that carried no cause", () => {
    // Nothing failed — the turn simply ran out of clock, and the notice already
    // says so. A generic "generation failed" here would contradict it and read
    // as a second, different verdict on the same turn.
    expect(turnErrorState(message(turn({ finishReason: "deadline" })), t, member, true)).toBeNull();
  });

  it("localizes an in-stream failure from its marker", () => {
    expect(
      turnErrorState(
        failed(assistantError("appstrate:chat-turn-error:rate_limited")),
        t,
        member,
        true,
      ),
    ).toEqual({
      text: "turn.error.rateLimited",
      retryable: true,
      requestId: undefined,
    });
    expect(
      turnErrorState(
        failed(
          assistantError(clientTurnErrorMarker(clientTurnErrorForCategory("upstream_unavailable"))),
        ),
        t,
        member,
        true,
      ),
    ).toMatchObject({ text: "turn.error.upstreamUnavailable", retryable: true });
  });

  it("reads a pre-stream 429 as rate limiting, whatever its code", () => {
    // The route rate limit and the chat capacity cap both answer 429 before the
    // stream opens: waiting clears either, so it keeps its Retry.
    for (const code of ["rate_limited", "chat_capacity"]) {
      expect(turnErrorState(failed(problem({ status: 429, code })), t, manager, true)).toEqual({
        text: "turn.error.rateLimited",
        retryable: true,
        requestId: undefined,
      });
    }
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
    // The 409 `usageRejectionResponse` answers once the org's deletion is reserved.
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
