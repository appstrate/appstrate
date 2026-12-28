// SPDX-License-Identifier: Apache-2.0

/**
 * FieldsStrategy — `api_key` / `basic` / `custom` acquisition: the user pastes
 * a credential bag, we validate + extract identity + persist. No `begin`
 * (non-interactive), no `reacquire` (a 401 surfaces as `needsReconnection`).
 *
 * Absorbs the former `connectIntegrationWithFields` verbatim so behaviour is
 * unchanged.
 */

import {
  parseAuthorizedUriPattern,
  renderAuthorizedUris,
  unrenderableAuthorizedUriFields,
} from "@appstrate/afps-shared/authorized-uris";
import { credentialTemplateRefs } from "@appstrate/afps-shared/credential-template";
import { isBlockedHost } from "@appstrate/afps-shared/ssrf";
import { toCredentialStringMap } from "@appstrate/connect/integration-credentials";
import type { ValidationFieldError } from "@appstrate/core/api-errors";

import {
  extractIdentity,
  readIntegrationAuth,
  saveIntegrationConnection,
  type IntegrationConnectionSummary,
} from "../integration-connections.ts";
import { maskCredentialLabel } from "./mask-label.ts";
import { validationFailed } from "../../lib/errors.ts";
import type {
  ConnectContext,
  ConnectCompleteInput,
  IntegrationConnectStrategy,
} from "./strategy.ts";
import {
  assertCredentialsMatchSchema,
  assertFieldsInput,
  requireNonEmptyCredentials,
} from "./strategy.ts";
import { resolveConnectionVariables } from "./connection-variables.ts";
import type { AfpsManifestAuth } from "../integration-manifest-helpers.ts";

const TITLE = "Invalid Connection Field";

/**
 * The credential fields that give an `authorized_uris` entry a host no call can reach: a private,
 * loopback or link-local one, which no operator allowlist exempts once a connection value names it
 * (`docs/site/self-hosting/isolation-and-security.mdx`, "Internal hosts"), or a spelling that
 * matches no target (`https://2130706433`). A name is not resolved: the address behind it is judged
 * at the call.
 */
export function unreachableHostFields(
  patterns: readonly string[],
  fields: Readonly<Record<string, string>>,
): string[] {
  const unreachable = patterns.flatMap((pattern) => {
    const declared = parseAuthorizedUriPattern(pattern);
    const [field] = credentialTemplateRefs(declared.kind === "url" ? declared.host : pattern);
    if (field === undefined) return [];
    const [uri] = renderAuthorizedUris([pattern], fields);
    // Unrenderable: `unrenderableAuthorizedUriFields` names the field.
    if (uri === undefined) return [];
    const rendered = parseAuthorizedUriPattern(uri);
    return rendered.kind === "url" && !isBlockedHost(rendered.host) ? [] : [field];
  });
  return [...new Set(unreachable)];
}

export class FieldsStrategy implements IntegrationConnectStrategy {
  async complete(
    ctx: ConnectContext,
    input: ConnectCompleteInput,
  ): Promise<IntegrationConnectionSummary> {
    const credentials = assertFieldsInput(input, "FieldsStrategy");
    const { manifest, auth } = await readIntegrationAuth(ctx.scope, ctx.integrationId, ctx.authKey);
    requireNonEmptyCredentials(credentials);

    // Rejects missing required fields AND wrong-cased keys (e.g. `apiKey` for a
    // manifest declaring `api_key`), which would otherwise persist a connection
    // that looks healthy but whose `delivery.http` injection silently no-ops at
    // runtime (the field lookup misses → empty value → nothing injected).
    assertCredentialsMatchSchema(auth.credentials?.schema, credentials);
    const variables = await resolveConnectionVariables(
      manifest,
      auth as unknown as AfpsManifestAuth,
      ctx.variables,
    );
    // An `authorized_uris` entry the submitted fields cannot render, or render with a host no call
    // can reach, would refuse every later call, so the connection is refused now. Never echoes the
    // value. Judged on the projection every read renders from, so a typed field (`port: 8443`)
    // passes here as there.
    const authorizedUris = auth.authorized_uris ?? [];
    const uriFields = toCredentialStringMap(credentials);
    const errors: ValidationFieldError[] = [
      ...unrenderableAuthorizedUriFields(authorizedUris, uriFields, variables ?? {}).map(
        ({ root, field, expected }) => ({
          field: root === "variable" ? `variables.${field}` : `credentials.${field}`,
          code: root === "variable" ? "unrenderable_variable" : "unrenderable_authorized_uri",
          title: TITLE,
          message: `must be ${expected}`,
        }),
      ),
      ...unreachableHostFields(authorizedUris, uriFields).map((field) => ({
        field: `credentials.${field}`,
        code: "egress_blocked",
        title: TITLE,
        message:
          "must name a public host, by name or by standard IP address; a private host is reached " +
          "only when the integration's own authorized_uris name it and the operator lists it in " +
          "EGRESS_ALLOW_INTERNAL_HOSTS",
      })),
    ];
    if (errors.length > 0) throw validationFailed(errors);

    const { accountId, identityLabel, identityClaims } = extractIdentity(
      manifest,
      ctx.authKey,
      credentials,
    );
    // No upstream identity → derive a recognisable label from the secret itself
    // (masked fingerprint, e.g. `fc****f10b`) rather than fall back to
    // "Connexion N". Only honoured on INSERT — the persist layer never touches
    // `label` on reconnect, so this stays stable.
    const labelHint = maskCredentialLabel(auth.credentials?.schema, credentials);
    return saveIntegrationConnection(ctx.scope, {
      packageId: ctx.integrationId,
      authKey: ctx.authKey,
      accountId,
      identityLabel,
      credentials,
      identityClaims,
      actor: ctx.actor,
      variables,
      ...(labelHint ? { labelHint } : {}),
      ...(ctx.target ? { connectionId: ctx.target.id } : {}),
      ...(ctx.delegated ? { delegated: true } : {}),
    });
  }
}
