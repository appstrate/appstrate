// SPDX-License-Identifier: Apache-2.0

/**
 * Remote run creation — entry point for the remote-runner route
 * (`POST /api/runs/remote`). The caller (CLI, GitHub Action, ...) is the
 * runner: we run the preflight gates, mint sink credentials, create the
 * `runs` row in `pending`, and return the credentials. Status transitions
 * flow back through the HMAC-signed event route (§run-event-ingestion).
 *
 * Platform-origin runs (the platform hosts the agent loop) do NOT
 * pass through here — they go straight to {@link prepareAndExecuteRun}
 * from `run-launch.ts` / `scheduler.ts`. Both paths share the
 * same building blocks: `runPreflightGates` (rate/concurrency/timeout +
 * `beforeUsage` hook), the connection-cascade resolver, the state-layer
 * `createRun` insert, and the `onRunStatusChange` event.
 *
 * The unified run-creation contract is this file plus its callers
 * (`routes/runs.ts`, `routes/runs-remote.ts`); there is no `docs/specs/`
 * directory in this repo.
 */

import { encrypt } from "@appstrate/connect";
import type { RecordedMessage } from "@appstrate/core/agent-message";
import { getEnv } from "@appstrate/env";
import { mintSinkCredentials, type SinkCredentials } from "../lib/mint-sink-credentials.ts";
import type { LoadedPackage } from "../types/index.ts";
import type { Actor } from "../lib/actor.ts";
import { extractRunAgentDenorm } from "../lib/package-helpers.ts";
import { freezeRunSpawnDependencies } from "./run-integration-versions.ts";
import {
  missingIntegrationConnection,
  resolveRunConnectionsOrError,
  type LaunchOverrides,
} from "./integration-connection-resolver.ts";
import type { IntegrationManifestCache } from "./integration-service.ts";
import type { ResolvedConnectionMap, RunIntegrationUnbound } from "@appstrate/core/integration";
import { createRun as createRunRow } from "./state/runs.ts";
import { versionRefOf } from "./agent-version-resolver.ts";
import { preflightGateApiError, runPreflightGates } from "./run-preflight-gates.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface SinkRequest {
  /** Client-requested TTL in seconds. Clamped to REMOTE_RUN_SINK_MAX_TTL_SECONDS. */
  ttlSeconds?: number;
}

interface CreateRunInput {
  runId: string;
  orgId: string;
  spaceId: string;
  actor: Actor | null;
  agent: LoadedPackage;
  message?: RecordedMessage | null;
  input?: Record<string, unknown> | null;
  apiKeyId?: string;
  overrideVersionLabel?: string;
  /**
   * Per-dependency version overrides for THIS run. `"draft"` opts a
   * declared skill/integration into its working copy; any other value replaces
   * the manifest pin. Persisted on `runs.dependency_overrides` and enforced by
   * `freezeRunSpawnDependencies` — an unsatisfiable pin aborts the run.
   */
  dependencyOverrides?: Record<string, string> | null;
  /** The launch override; its ids persist on `runs.connection_overrides`. */
  launchOverrides?: LaunchOverrides | null;
  /** Client-requested sink TTL. */
  sink?: SinkRequest;
  /** CLI-provided execution environment metadata (os, cli version, git sha, ...). */
  contextSnapshot?: Record<string, unknown>;
  /** Resolved by `lib/runner-context.ts` from request headers + auth context. */
  runnerName?: string | null;
  runnerKind?: string | null;
  /**
   * Per-call-graph memo for integration manifest fetches. The inline branch of
   * `POST /api/runs/remote` passes the one its preflight already seeded, so
   * this path shares it the way the platform kickoff does; the registry branch
   * has none and gets the Map created below.
   */
  manifestCache?: IntegrationManifestCache;
}

interface CreateRunResult {
  runId: string;
  sinkCredentials: SinkCredentials;
}

// ---------------------------------------------------------------------------
// Public entry point — preflight, mint sink, insert row, no execution
// ---------------------------------------------------------------------------

/**
 * Create a remote run: run the preflight gates, mint sink
 * credentials, insert the `runs` row in `pending`, and return — the CLI
 * executes on its own host and posts signed events back. Every refusal is
 * thrown as an `ApiError`, the same envelopes `runPipeline` throws, and no
 * row is inserted.
 */
export async function createRun(input: CreateRunInput): Promise<CreateRunResult> {
  const {
    runId,
    orgId,
    spaceId,
    actor,
    message,
    input: runInput,
    apiKeyId,
    contextSnapshot,
    overrideVersionLabel,
  } = input;

  // Readiness (`validateAgentReadiness`) is NOT re-run here. The single
  // caller — `POST /api/runs/remote` — already validates the
  // (agent, input, spaceId, actor) tuple before it gets here: the
  // `registry` branch runs `resolveRunPreflight`, the `inline`
  // branch runs it inside `runInlinePreflight`. Running it again would repeat
  // that work; the connection cascade below still re-resolves, which catches a
  // change in between.

  // --- Shared preflight: rate, concurrency, timeout cap, beforeUsage hook.
  //     Single source of truth across platform / remote / scheduled origins.
  //
  //     The hook is NOT skipped on this path — it is dispatched with the facts
  //     that describe a remote run, and the module decides:
  //
  //     `credentialSource: null` — a remote-origin run resolves NO platform
  //     model at creation (the runner executes on its own host with its own
  //     model + credentials; `runs.model_source` stays NULL — see the
  //     createRunRow comment below), so the credential that will pay for
  //     inference is genuinely unknown here and the model component is
  //     unquotable. Any inference the run DOES route through the platform's
  //     system proxy is admitted at that seam (`system-proxy-admission.ts`),
  //     where the source is known, and metered per-call on the proxy rows
  //     (`credential_source:"system"`).
  //
  //     `executionPlane: "remote"` — the caller supplies the host, so the
  //     platform funds no compute and the compute component is zero. Together
  //     the two facts describe a fully self-funded operation, which is what a
  //     module short-circuits instead of the platform pre-classifying it as
  //     free (that pre-classification was the old spurious-402 workaround).
  const gates = await runPreflightGates({
    orgId,
    agent: input.agent,
    credentialSource: null,
    executionPlane: "remote",
  });
  if (!gates.ok) throw preflightGateApiError(gates.error);
  const { agent } = gates;

  // --- Freeze integration manifest versions (remote-path mirror of
  //     run-pipeline Step 2a). MUST run before the connection cascade so the
  //     cascade reads the pinned manifests, and before the row insert so the
  //     frozen map persists — the runtime credential path (origin-agnostic,
  //     served the same to remote runs) reads it back. Without this a remote
  //     run silently served the mutable draft and never failed loud on an
  //     unsatisfiable pin. A shared `manifestCache` dedupes the cascade reads.
  const manifestCache: IntegrationManifestCache = input.manifestCache ?? new Map();
  const resolvedIntegrationVersions = await freezeRunSpawnDependencies({
    agent,
    orgId,
    dependencyOverrides: input.dependencyOverrides ?? null,
    manifestCache,
  });

  // --- Snapshot the connection cascade (remote-path mirror of
  //     run-pipeline). `launchOverrides` is the value the route's readiness
  //     pass resolved with — the remote body's `connection_overrides` — so the
  //     two resolve the same cascade. A failure at this point is therefore a
  //     between-readiness-and-now race (connection deleted, new admin pin), and
  //     it answers the same 409 `missing_integration_connection` the readiness
  //     check does.
  const versionRef = versionRefOf(overrideVersionLabel);
  let resolvedConnections: ResolvedConnectionMap | null = null;
  let integrationsUnbound: RunIntegrationUnbound[] | undefined;
  if (actor) {
    const outcome = await resolveRunConnectionsOrError(
      {
        agentManifest: agent.manifest as Record<string, unknown>,
        packageId: agent.id,
        actor,
        scope: { orgId, spaceId },
        launchOverrides: input.launchOverrides ?? null,
        // The remote runner calls no server without a credential.
        noServeWithoutConnection: true,
        // Reads the pinned manifests frozen just above (auth keys / scopes match
        // what the spawn will use).
        manifestCache,
      },
      versionRef,
    );
    if (!outcome.ok) throw outcome.error;
    resolvedConnections = outcome.resolved;
    integrationsUnbound = outcome.integrationsUnbound;
    // The remote api_call tool takes no argument addressing a set member.
    const multi = Object.entries(resolvedConnections ?? {})
      .filter(([, set]) => set.length > 1)
      .map(([integrationId]) => integrationId);
    if (multi.length > 0) {
      throw missingIntegrationConnection(
        multi.map((integrationId) => ({
          field: `integrations.${integrationId}`,
          code: "remote_binds_one_connection",
          title: "Remote Run Binds One Connection",
          message:
            `Remote runs bind one connection per integration, but this run's connection choice binds ` +
            `several to '${integrationId}' — the remote runner's api_call tool cannot say which one ` +
            `to use. Name one in connection_overrides or pick one with a member pin, or run the ` +
            `agent on the platform. A set an admin pin or an enforced org default imposes is bound ` +
            `whole, with any addition: one imposing several, or one plus an addition, is refused ` +
            `here.`,
        })),
        versionRef,
      );
    }
  }

  // --- Mint sink credentials ---
  const env = getEnv();
  const ttlSeconds = Math.min(
    input.sink?.ttlSeconds ?? env.REMOTE_RUN_SINK_DEFAULT_TTL_SECONDS,
    env.REMOTE_RUN_SINK_MAX_TTL_SECONDS,
  );
  const credentials = mintSinkCredentials({
    runId,
    appUrl: env.APP_URL,
    ttlSeconds,
  });

  // --- Insert run row via the state-layer helper (single source of truth
  //     for runs inserts — covers runNumber allocation, space-scoping, and
  //     sink bookkeeping consistently across both origins).
  const agentDenorm = extractRunAgentDenorm(agent);

  // Note: `modelSource` is deliberately NOT stamped on remote runs — this path
  // resolves no platform model (the CLI/runner executes on its own host with
  // its own model + credentials), so `runs.model_source` stays NULL. Runner
  // ledger rows (source="runner") inherit that NULL `credential_source` and are
  // therefore never attributed to platform credentials. That is the invariant
  // that prevents double-counting: a remote run's system-model inference flows
  // through `/api/llm-proxy`, whose proxy rows ARE stamped
  // `credential_source:"system"` and carry the attribution; the null-stamped
  // runner row is the un-attributed mirror. (The platform path resolves a model
  // at creation and stamps `modelSource` — see `run-context-builder.ts`.)
  await createRunRow(
    { orgId, spaceId },
    {
      id: runId,
      packageId: agent.id,
      actor,
      message,
      messageAuthored: message ? false : null,
      input: runInput ?? null,
      apiKeyId,
      agentScope: agentDenorm.scope,
      agentName: agentDenorm.name,
      messageField: agentDenorm.messageField,
      runOrigin: "remote",
      modelId: null,
      inferenceRoute: null,
      sinkSecretEncrypted: encrypt(credentials.secret),
      sinkExpiresAt: new Date(credentials.expiresAt),
      connectionOverrides: input.launchOverrides?.ids ?? null,
      resolvedConnections,
      integrationsUnbound,
      dependencyOverrides: input.dependencyOverrides ?? null,
      resolvedIntegrationVersions,
      ...(overrideVersionLabel ? { versionLabel: overrideVersionLabel } : {}),
      versionRef,
      ...(contextSnapshot !== undefined ? { contextSnapshot } : {}),
      runnerName: input.runnerName ?? null,
      runnerKind: input.runnerKind ?? null,
    },
  );

  // The `run.started` status-change event is NOT emitted here. The DB row
  // is still `pending` at this point — the run only transitions to
  // `running` when the runner posts its first signed event. Emitting
  // `started` now would fire the webhook before the actual DB transition
  // (and never again when it happened). `persistEventAndAdvance` emits
  // `onRunStatusChange` for remote-origin runs at the real transition.

  return { runId, sinkCredentials: credentials };
}
