// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The one `api_call` sequence of every path (platform proxy, local CLI): prepare the call
 * from its templates, refuse what the URL policy refuses, send it through {@link fetchApiCall},
 * and replay once, with a refreshed set, a 401 its injected credential got. Each path injects its
 * credential source, how an attempt is written, its cookie store and network trust, and words the
 * outcome itself.
 */

import { UnsendableValueError, type QueryCredential } from "@appstrate/afps-shared/delivery-http";
import { prepareApiCallRequest, type PreparedApiCallRequest } from "./api-call-request.ts";
import {
  classifyApiCallFailure,
  fetchApiCall,
  mayHaveReachedUpstream,
  type ApiCallFailureClass,
  type FetchApiCallOptions,
} from "./api-call-engine.ts";
import { URL_POLICY_REFUSAL_CODE, type ApiCallFailureCode } from "./api-call-failure-codes.ts";
import type { CookieScope } from "./cookie-jar.ts";
import {
  injectedQueryCredential,
  type HttpDeliveryInjectionDecision,
  type HttpDeliveryPlan,
} from "./http-delivery.ts";
import {
  credentialUrlPolicy,
  redactionFields,
  urlPolicyRefusalMessage,
  type CredentialUrlPolicy,
} from "./credential-guard.ts";
import { templateHost } from "./template-vars.ts";

/** What a credential source yields: the fields, and the allowlist rendered with them. */
export interface ApiCallCredentialSet {
  credentials: Readonly<Record<string, string>>;
  /** Null or empty authorizes nothing. */
  authorizedUris: readonly string[] | null;
  allowAllUris: boolean;
  /** What the proxy injects itself; null when it injects nothing. */
  delivery: HttpDeliveryPlan | null;
}

/** One attempt's request, as its caller writes it for a credential set. */
export interface ApiCallAttempt {
  /** Headers with the credential a header carries, body, signal, transport options. */
  init: RequestInit;
  /** A `query` one is not in `init`: the engine writes it on each request. */
  injection: HttpDeliveryInjectionDecision;
}

export interface ApiCallExchange<C extends ApiCallCredentialSet> {
  response: Response;
  /** May carry credentials: never for a message. */
  finalUrl: string;
  hops: number;
  credentialsForwarded: boolean;
  attempt: ApiCallAttempt;
  /** The set the answer judges: injected and carried to the terminal hop. */
  answered: C | null;
  /** The credential values a message about this exchange scrubs. */
  credentialFields: Readonly<Record<string, string>>;
}

export type ApiCallOutcome<C extends ApiCallCredentialSet> =
  | {
      ok: true;
      exchange: ApiCallExchange<C>;
      /** Why a refreshed set was not replayed: it no longer fills the call. */
      unfitRefresh?: string;
      policy: CredentialUrlPolicy;
    }
  | {
      ok: false;
      stage: "prepare";
      refusal: Extract<ReturnType<typeof prepareApiCallRequest>, { ok: false }>["refusal"];
    }
  /** `message` names no value, only the target's host as its template writes it. */
  | { ok: false; stage: "policy"; code: ApiCallFailureCode; message: string }
  | {
      ok: false;
      /** `inject`: the credential cannot be written where it goes, nothing was sent. */
      stage: "inject" | "send";
      error: unknown;
      failure: ApiCallFailureClass;
      /** A request may have reached the upstream. */
      dispatched: boolean;
      /** The 401 the failed attempt was replaying. */
      replayOf: ApiCallExchange<C> | null;
    };

export interface ApiCallSequence<C extends ApiCallCredentialSet> extends Pick<
  FetchApiCallOptions,
  | "integrationId"
  | "declaredUris"
  | "internalHost"
  | "refusedTarget"
  | "followsRedirect"
  | "bodyLength"
  | "fetchFn"
  | "resolveHost"
  | "logger"
> {
  /** As the caller wrote them, `{{field}}` placeholders included. */
  target: string;
  headers: Readonly<Record<string, string>>;
  /** A text body to substitute; null when none is. */
  body: string | null;
  /** The strings of a structured body, which the caller renders through `renderPart`. */
  bodyParts?: readonly string[];
  credentials: C;
  /** The set makes the call carry a credential the URL policy must bound. */
  injectsCredential: (request: PreparedApiCallRequest, set: C) => boolean;
  /** Throws an {@link UnsendableValueError} when no header can carry the credential. */
  attempt: (request: PreparedApiCallRequest, set: C) => ApiCallAttempt | Promise<ApiCallAttempt>;
  /** The call's cookie view, given the hosts sharing cookies (null: every host). */
  cookies?: (
    literalAllowlist: readonly string[] | null,
  ) => CookieScope | undefined | Promise<CookieScope | undefined>;
  /** The set a 401 answered by `rejected` is replayed with; null keeps the 401. */
  refresh?: (rejected: C) => Promise<C | null>;
  /** Asked of the rendered target before the URL policy: a throw refuses the call. */
  checkTarget?: (url: string) => void;
  /**
   * Once `signal` aborts, the call stops before its first attempt, after that attempt's answer or
   * before a replay: `onCancelled` gets the answer standing for the call, then the abort throws.
   */
  cancel?: { signal: AbortSignal; onCancelled: (answer: ApiCallExchange<C> | null) => void };
}

/** Runs one `api_call`; any throw not documented on {@link ApiCallSequence} is a caller's own. */
export async function runApiCall<C extends ApiCallCredentialSet>(
  call: ApiCallSequence<C>,
): Promise<ApiCallOutcome<C>> {
  const { credentials: first, declaredUris, cancel } = call;
  const prepareFor = (set: C) =>
    prepareApiCallRequest({
      target: call.target,
      headers: call.headers,
      body: call.body,
      ...(call.bodyParts ? { bodyParts: call.bodyParts } : {}),
      fields: set.credentials,
    });
  const prepared = prepareFor(first);
  if (!prepared.ok) return { ok: false, stage: "prepare", refusal: prepared.refusal };
  const { url, templates } = prepared.request;
  call.checkTarget?.(url);

  const authorizedUris = first.authorizedUris ?? [];
  const policy = credentialUrlPolicy({
    target: url,
    templates,
    fields: first.credentials,
    allowAllUris: first.allowAllUris,
    declaredUris,
    authorizedUris,
    injectsCredential: call.injectsCredential(prepared.request, first),
  });
  const targetHost = templateHost(call.target);
  if (policy.refuse) {
    return {
      ok: false,
      stage: "policy",
      code: URL_POLICY_REFUSAL_CODE[policy.refuse],
      message: urlPolicyRefusalMessage(policy.refuse, call.integrationId, targetHost),
    };
  }

  const checkpoint = (answer: ApiCallExchange<C> | null) => {
    if (!cancel?.signal.aborted) return;
    cancel.onCancelled(answer);
    cancel.signal.throwIfAborted();
  };
  // Every header that carried a credential on any attempt: a hop leaving the allowlist strips them.
  const credentialHeaders = new Set<string>();
  let cookies: Promise<CookieScope | undefined> | undefined;

  const send = async (
    set: C,
    request: PreparedApiCallRequest,
    replayOf: ApiCallExchange<C> | null,
  ): Promise<ApiCallExchange<C> | Extract<ApiCallOutcome<C>, { stage: "inject" | "send" }>> => {
    checkpoint(replayOf);
    let attempt: ApiCallAttempt;
    let queryCredential: QueryCredential | undefined;
    try {
      attempt = await call.attempt(request, set);
      queryCredential = injectedQueryCredential(attempt.injection);
    } catch (error) {
      if (!(error instanceof UnsendableValueError)) throw error;
      const failure = classifyApiCallFailure(error);
      return { ok: false, stage: "inject", error, failure, dispatched: false, replayOf };
    }
    for (const name of request.credentialHeaders) credentialHeaders.add(name);
    const { injection } = attempt;
    if (injection.kind !== "none" && injection.in === "header") {
      credentialHeaders.add(injection.name);
    }
    // Siblings share cookies only across hosts the manifest names literally, never a rendered one.
    cookies ??= Promise.resolve(call.cookies?.(policy.allowAllUris ? null : declaredUris));
    const jar = await cookies;
    const credentialFields = redactionFields(policy, set.credentials, set.delivery);
    try {
      const { integrationId, internalHost, refusedTarget, followsRedirect, bodyLength } = call;
      const { fetchFn, resolveHost, logger } = call;
      const sent = await fetchApiCall({
        integrationId,
        // A replay keeps the target's first rendering and the first set's allowlist.
        url,
        init: attempt.init,
        authorizedUris,
        declaredUris,
        // The policy's, not the raw flag: a templated credential must not leave the allowlist.
        allowAllUris: policy.allowAllUris,
        credentialHeaders: [...credentialHeaders],
        ...(queryCredential ? { queryCredential } : {}),
        internalHost,
        targetHost,
        credentialFields,
        ...(jar ? { cookies: jar } : {}),
        ...(refusedTarget ? { refusedTarget } : {}),
        ...(followsRedirect ? { followsRedirect } : {}),
        ...(bodyLength !== undefined ? { bodyLength } : {}),
        ...(fetchFn ? { fetchFn } : {}),
        ...(resolveHost ? { resolveHost } : {}),
        ...(logger ? { logger } : {}),
      });
      const answered = injection.kind === "inject" && sent.credentialsForwarded ? set : null;
      return { ...sent, attempt, answered, credentialFields };
    } catch (error) {
      const failure = classifyApiCallFailure(error);
      const dispatched = mayHaveReachedUpstream(failure);
      return { ok: false, stage: "send", error, failure, dispatched, replayOf };
    }
  };

  const answer = await send(first, prepared.request, null);
  if ("ok" in answer) return answer;
  checkpoint(answer);
  if (answer.response.status !== 401 || !answer.answered || !call.refresh) {
    return { ok: true, exchange: answer, policy };
  }
  const fresh = await call.refresh(answer.answered);
  // Headers and body are substituted again from the refreshed set; a set that no longer fills the
  // call is not replayed, and the 401 stands.
  const again = fresh ? prepareFor(fresh) : null;
  if (!fresh || !again?.ok) {
    const unfit = again && !again.ok ? { unfitRefresh: again.refusal.message } : {};
    return { ok: true, exchange: answer, policy, ...unfit };
  }
  const replay = await send(fresh, again.request, answer);
  return "ok" in replay ? replay : { ok: true, exchange: replay, policy };
}
