// SPDX-License-Identifier: Apache-2.0

/**
 * OrchestratedStrategy — code-driven login (spec §4.3). For the irreducible
 * cases the declarative Login can't express: CSRF/HTML scraping, stateful
 * cookie-jars, magic-links. The integration ships a `login` MCP tool; the
 * connect-run substrate executes it in a sandbox and returns a
 * {@link CredentialBundle}.
 *
 * Boundary (spec §4.7): EXECUTION (running the untrusted tool) lives in the
 * connect-run substrate and is reached here through an injected
 * {@link ConnectToolExecutor} — so this orchestration owns only strategy
 * selection + PERSISTENCE and stays unit/DB-testable without a container. The
 * executor's production binding (the connect-run substrate — sidecar run-start
 * hook / ephemeral spawn for `runAt: link`) is wired separately; the security
 * contract it must honour is fixed here:
 *
 *   - the tool receives field NAMES only (`inputFields`) — substitution of the
 *     transient `inputs` happens proxy-side, never in tool code;
 *   - the returned bundle's `outputs` are validated against `produces`
 *     (enforced inside the executor);
 *   - `persistLoginSecret` persists the bootstrap `inputs` in the v2 envelope's
 *     NON-injectable plane (so a future re-bootstrap can re-run the tool),
 *     never reachable by the injection path.
 */

import { getAppstrateConnectMeta } from "@appstrate/core/integration";
import { invalidRequest } from "../../lib/errors.ts";
import type { IntegrationManifest } from "@appstrate/core/integration";
import {
  type AfpsManifestAuth,
  type AfpsManifestConnect,
} from "../integration-manifest-helpers.ts";
import type { SpaceScope } from "../../lib/scope.ts";
import type { Actor } from "@appstrate/connect";
import {
  extractIdentity,
  persistCredentialBundle,
  readIntegrationAuth,
  type IntegrationConnectionSummary,
} from "../integration-connections.ts";
import type {
  ConnectContext,
  ConnectCompleteInput,
  CredentialBundle,
  IntegrationConnectStrategy,
} from "./strategy.ts";
import { assertFieldsInput, requireNonEmptyCredentials, connectionTarget } from "./strategy.ts";
import { resolveConnectionVariables } from "./connection-variables.ts";

/** One connect-tool login run, handed to the {@link ConnectToolExecutor}. */
export interface ConnectToolExecution {
  scope: SpaceScope;
  /** Acquiring actor on first connect; absent on a system re-bootstrap (reacquire). */
  actor?: Actor;
  integrationId: string;
  authKey: string;
  manifest: IntegrationManifest;
  /**
   * The published version `manifest` was read from (the archive the sidecar fetches is that
   * version's), `null` for a system integration or a draft.
   */
  bundleVersion: string | null;
  /** MCP tool name from `connect.tool`. */
  toolName: string;
  /** Declared injectable outputs (`connect.produces`) — the runner validates against this. */
  produces?: readonly string[];
  /**
   * Transient bootstrap secrets (the submitted credential bag). Installed on
   * the egress path so the tool's `api_call` bodies resolve `{{name}}`
   * placeholders proxy-side. NEVER passed to tool code. Values are JSON-typed
   * (any of string/number/boolean/object/array) per JSON Schema 2020-12 §7.5.
   */
  inputs: Record<string, unknown>;
  /** Names of the bootstrap fields the tool may reference as `{{name}}`. */
  inputFields: string[];
}

/**
 * Executes a connect-tool login dance in the sandbox and returns the captured
 * bundle. The boundary the OrchestratedStrategy depends on; production binds
 * the connect-run substrate, tests inject a fake.
 */
export interface ConnectToolExecutor {
  run(execution: ConnectToolExecution): Promise<CredentialBundle>;
}

export class OrchestratedStrategy implements IntegrationConnectStrategy {
  constructor(private readonly executor: ConnectToolExecutor) {}

  async complete(
    ctx: ConnectContext,
    input: ConnectCompleteInput,
  ): Promise<IntegrationConnectionSummary> {
    const credentials = assertFieldsInput(input, "OrchestratedStrategy");
    const { manifest, bundleVersion, auth } = await readIntegrationAuth(
      ctx.scope,
      ctx.integrationId,
      ctx.authKey,
    );
    // AFPS: `connect.tool` is the marker object `{}`; the orchestrated-tool
    // name + run policy (`tool`, `run_at`, `produces`, `persist_login_secret`)
    // live under `connect._meta["dev.appstrate/connect"]`.
    const connect = auth.connect as AfpsManifestConnect | undefined;
    const connectMeta = getAppstrateConnectMeta(connect);
    const tool = connectMeta?.tool;
    if (connect?.tool === undefined || !tool) {
      throw invalidRequest(`Auth '${ctx.authKey}' has no connect.tool declaration`);
    }
    requireNonEmptyCredentials(credentials);
    const variables = await resolveConnectionVariables(
      manifest,
      auth as unknown as AfpsManifestAuth,
      ctx.variables,
    );

    const bundle = await this.executor.run({
      scope: ctx.scope,
      actor: ctx.actor,
      integrationId: ctx.integrationId,
      authKey: ctx.authKey,
      manifest,
      bundleVersion,
      toolName: tool,
      produces: connectMeta?.produces,
      inputs: credentials,
      inputFields: Object.keys(credentials),
    });

    // Identity from injectable outputs + promoted claims — same mapping the
    // other strategies use.
    const identitySource = { ...bundle.outputs, ...(bundle.identityClaims ?? {}) };
    const identity = extractIdentity(manifest, ctx.authKey, identitySource);

    // persistLoginSecret → persist the bootstrap bag in the NON-injectable
    // `inputs` plane (v2 envelope), so a later re-bootstrap can re-run the tool.
    const persistInputs = connectMeta?.persist_login_secret ? credentials : undefined;

    const target = connectionTarget(ctx);

    const summary = await persistCredentialBundle(target, {
      credentials: bundle.outputs,
      ...(persistInputs ? { inputs: persistInputs } : {}),
      accountId: identity.accountId,
      identityLabel: identity.identityLabel,
      identityClaims: { ...(bundle.identityClaims ?? {}), ...identity.identityClaims },
      scopesGranted: bundle.scopesGranted ?? [],
      expiresAt: bundle.expiresAt ? new Date(bundle.expiresAt) : null,
      variables,
      ...(ctx.target ? {} : { packageId: ctx.integrationId, authKey: ctx.authKey }),
    });
    // insert / update-owned always return a summary (or throw).
    return summary!;
  }
}
