// SPDX-License-Identifier: Apache-2.0

/**
 * Orchestration-side `connect` strategy contract (spec §4.7 boundary).
 *
 * The ambient context/option types live HERE (apps/api is their only consumer);
 * the strategies additionally PERSIST (they own the DB) and so return the
 * persisted {@link IntegrationConnectionSummary}. They realize the contract by
 * building a bundle internally and routing it through the single
 * `persistCredentialBundle` writer.
 *
 * Re-acquisition is OAuth2-only and goes through `refreshConnectionCredential`
 * (`services/integration-token-refresh.ts`) from the live resolvers — not a
 * strategy method — because the only refreshable auth type is `oauth2`.
 */

import type { Actor, IntegrationOAuthCallbackResult } from "@appstrate/connect";
import type { CredentialBundle } from "@appstrate/connect/connect";
import type {
  IntegrationConnectionSummary,
  PersistTarget,
  ReconnectTarget,
} from "../integration-connections.ts";
import type { JSONSchemaObject } from "@appstrate/core/form";
import { ApiError, invalidRequest, validationFailed } from "../../lib/errors.ts";
import { validateConnectionCredentials } from "../schema.ts";

export type { CredentialBundle };

/**
 * Ambient context handed to every strategy call: who is connecting, to which
 * integration auth, and (for reconnect/upgrade) which existing row to target.
 */
export interface ConnectContext {
  scope: { orgId: string; spaceId: string };
  actor: Actor;
  integrationId: string;
  authKey: string;
  /** The reconnect / scope-upgrade target, read once at the door. Absent on a fresh connect. */
  target?: ReconnectTarget;
  /** Started by a delegated credential: the row it writes or reconnects is scoped to the space. */
  delegated?: boolean;
  /**
   * The connection variables submitted (AFPS §7.12); absent when none were. Every strategy
   * validates them (`resolveConnectionVariables`) before use and persists what that returns.
   */
  variables?: Readonly<Record<string, string>>;
  /**
   * Told once an oauth2 `connect.login` grant may have reached the token endpoint: from then on
   * a refusal may follow a redemption, so the hosted form's single-use page session stays spent.
   */
  onGrantPresented?: () => void;
}

/** Options for the interactive `begin` step (OAuth2 authorize URL). */
export interface BeginOptions {
  /** Final scope set requested in the authorize URL (already unioned). */
  scopes?: string[];
  /** An OAuth client the caller chose for this connect, ahead of the effective default. */
  clientRef?: string;
}

/** Result of `begin` — a browser redirect plus the CSRF/correlation state. */
export interface BeginResult {
  redirectUrl: string;
  state: string;
}

/**
 * Terminal acquisition input for the orchestration layer.
 *
 * `oauth2-result` carries the already-exchanged callback result: the token
 * exchange (and its `OAuthCallbackError` UX mapping) stays in the stateless
 * /callback route because the actor/scope context is reconstructed from the
 * signed OAuth state during the exchange. The strategy then does identity
 * extraction + persist.
 */
export type ConnectCompleteInput =
  | { kind: "oauth2-result"; result: IntegrationOAuthCallbackResult }
  // `credentials` is typed `Record<string, unknown>` because JSON Schema
  // 2020-12 §7.5 permits credential field values of any JSON type (number,
  // boolean, object, array) — narrowing to `string` would silently reject
  // well-formed non-string credential shapes before the manifest's
  // `credentials.schema` (AJV) ever sees them.
  | { kind: "fields"; credentials: Record<string, unknown> };

export interface IntegrationConnectStrategy {
  /** Interactive step (OAuth2 only): authorize URL + state. */
  begin?(ctx: ConnectContext, opts: BeginOptions): Promise<BeginResult>;
  /** Terminal acquisition → persisted connection summary. */
  complete(ctx: ConnectContext, input: ConnectCompleteInput): Promise<IntegrationConnectionSummary>;
}

// ─────────────────────────────────────────────
// Shared `complete()` guards (every non-OAuth strategy uses these)
// ─────────────────────────────────────────────

/**
 * Assert the terminal acquisition input is the `fields` shape that every
 * non-OAuth strategy's `complete()` requires, and return its credentials.
 */
export function assertFieldsInput(
  input: ConnectCompleteInput,
  strategyName: string,
): Record<string, unknown> {
  if (input.kind !== "fields") {
    throw new Error(`${strategyName}.complete: unexpected input kind '${input.kind}'`);
  }
  return input.credentials;
}

/** Reject an empty credential bag with the shared `invalidRequest` UX. */
export function requireNonEmptyCredentials(credentials: Record<string, unknown>): void {
  if (!credentials || Object.keys(credentials).length === 0) {
    throw invalidRequest("credentials payload cannot be empty", "credentials");
  }
}

/**
 * The credentials checked against `credentials.schema` and typed by it. A mismatch is a 400
 * `validation_failed` with one item per `credentials.<field>`: `required` for a required value left
 * empty, `invalid_credential` otherwise, so a form words it beside its input; the validator's own
 * message (a regex, in English) stays in `message`.
 */
export function assertCredentialsMatchSchema(
  schema: unknown,
  credentials: Record<string, unknown>,
): Record<string, unknown> {
  const declared = schema as JSONSchemaObject | undefined;
  const result = validateConnectionCredentials(declared, credentials);
  if (!result.valid) {
    const required = new Set(Array.isArray(declared?.required) ? declared.required : []);
    throw validationFailed(
      result.errors.map(({ field, message }) => ({
        // An error at the root (or an uncompilable schema) blames the bag as a whole.
        field: field ? `credentials.${field}` : "credentials",
        ...(required.has(field) && (credentials[field] ?? "") === ""
          ? { code: "required" }
          : { code: "invalid_credential" }),
        title: "Invalid Credential",
        message,
      })),
    );
  }
  return result.data ?? credentials;
}

/**
 * What a `login_rejected` refused, as the RFC 9457 extension member `login_refusal`, so a client
 * words it without parsing the detail: `grant` — an oauth2 token request refused the submitted
 * grant; `integration` — the integration's login tool refused, saying why in `integration_diagnostic`
 * (its own text, untranslated). Absent: the service refused the submitted credentials.
 */
type LoginRefusal = { kind: "grant" } | { kind: "integration"; diagnostic: string };

/** Credentials the service refused: a 400 naming the remedy. `diagnostic` never holds a value. */
export function loginRejected(diagnostic: string, refusal?: LoginRefusal): ApiError {
  return new ApiError({
    status: 400,
    code: "login_rejected",
    title: "Login Rejected",
    detail: `${diagnostic} Check the credentials you submitted and try again.`,
    param: "credentials",
    ...(refusal
      ? {
          extensions: {
            login_refusal: refusal.kind,
            ...(refusal.kind === "integration"
              ? { integration_diagnostic: refusal.diagnostic }
              : {}),
          },
        }
      : {}),
  });
}

/** A login input the login request cannot carry where it sits (a line break in a header value, a `null`). */
export function loginInputUnencodable(field: string): ApiError {
  return new ApiError({
    status: 400,
    code: "login_input_unencodable",
    title: "Login Input Unencodable",
    detail: `The value of '${field}' is one this request cannot carry where it is placed.`,
    param: `credentials.${field}`,
  });
}

/** Submitted values that put the login URL's host somewhere the auth's `authorized_uris` refuse. */
export function loginUrlRefused(fields: readonly string[]): ApiError {
  const detail = `No address this login may reach comes from ${fields.map((f) => `'${f}'`).join(", ")}.`;
  return new ApiError({
    status: 400,
    code: "login_url_refused",
    title: "Login URL Refused",
    detail,
    param: fields.length === 1 ? `credentials.${fields[0]}` : "credentials",
    errors: fields.map((f) => ({
      field: `credentials.${f}`,
      code: "login_url_refused",
      message: detail,
    })),
  });
}

/** A login target that is unreachable, throttling or failing; `retryAfter` is its own, in seconds. */
export function loginUpstreamUnavailable(retryAfter: number | undefined): ApiError {
  return new ApiError({
    status: 502,
    code: "login_upstream_unavailable",
    title: "Login Upstream Unavailable",
    detail: "The service could not complete the login. Try again later.",
    ...(retryAfter !== undefined ? { retryAfter } : {}),
  });
}

/** A login the service did not finish in time: not a server bug, retrying is the remedy. */
export function loginTimedOut(timeoutMs: number): ApiError {
  return new ApiError({
    status: 504,
    code: "timeout",
    title: "Gateway Timeout",
    detail: `The connection attempt timed out after ${timeoutMs}ms — the login did not complete in time. Please try again.`,
  });
}

/**
 * Build the {@link PersistTarget} for a strategy write: an owner-scoped update
 * when reconnecting an existing connection, otherwise a fresh insert.
 */
export function connectionTarget(ctx: ConnectContext): PersistTarget {
  return ctx.target
    ? {
        kind: "update-owned",
        scope: ctx.scope,
        actor: ctx.actor,
        connectionId: ctx.target.id,
        // Re-stamp (integrationId, authKey) into the update target so a
        // caller-supplied `connectionId` for a different integration matches
        // zero rows instead of overwriting an unrelated connection.
        packageId: ctx.integrationId,
        authKey: ctx.authKey,
        ...(ctx.delegated ? { delegated: true } : {}),
      }
    : {
        kind: "insert",
        scope: ctx.scope,
        actor: ctx.actor,
        ...(ctx.delegated ? { delegated: true } : {}),
      };
}
