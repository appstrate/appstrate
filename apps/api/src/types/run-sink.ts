// SPDX-License-Identifier: Apache-2.0

/**
 * Pure-types module for the run-sink context populated by the
 * `verifyRunSignature` middleware.
 *
 * Split out from `services/run-event-ingestion.ts` so that
 * `types/index.ts` can reference the shape without pulling in the
 * service's runtime imports (which transitively touch
 * `@appstrate/connect` and `@appstrate/afps-runtime/resolvers`).
 * Web-side TypeScript consumers that import `AppEnv` therefore don't
 * accidentally compile the resolver/fetch-heavy modules.
 */

// Type-only (erased at emit), so the "no runtime imports" rule above holds.
import type { ModelCost } from "@appstrate/core/module";
import type { InferenceRoute } from "@appstrate/db/schema";
import type { ModelPayer } from "@appstrate/core/model-payer";

/**
 * Narrow projection of the `runs` row used for event dispatch, whichever sink the events come
 * through, and for the signature check of the HTTP one.
 */
export interface RunSinkContext {
  id: string;
  orgId: string;
  spaceId: string;
  packageId: string;
  /** The run's actor (`runs.user_id` / `runs.end_user_id`): whose memories and slots its tools write. */
  userId: string | null;
  endUserId: string | null;
  /** The conversation the run is a message of (`isChatMessage`). */
  messageSessionId: string | null;
  /** The run that opened the exchange it continues (`runs.conversation_id`). */
  conversationId: string | null;
  /** The agent was its owner's assistant at launch (`runs.of_assistant`): its memory is theirs alone. */
  ofAssistant: boolean;
  runOrigin: "platform" | "remote";
  /** The secret a remote run's runner signs with, and its expiry: null on a run this process hosts. */
  sinkSecretEncrypted: string | null;
  sinkExpiresAt: Date | null;
  sinkClosedAt: Date | null;
  lastEventSequence: number;
  startedAt: Date;
  /**
   * The agent definition the run executes — `"draft"` or a concrete semver
   * stamped at kickoff. Finalize reads the output schema from the
   * manifest AT this ref (`getRunEffectiveAgent`) so a post-kickoff draft
   * edit cannot change a pinned run's output contract.
   */
  versionRef: string;
  /**
   * Whose credential pays the run's model (`runs.model_source`), resolved at run creation;
   * null on a remote run. Decides how its runner ledger row is priced.
   */
  modelSource: ModelPayer | null;
  /** `runs.payer_user_id`: the member whose own credential pays this run, null when no member pays. Stamped on the runner ledger rows. */
  payerUserId: string | null;
  /** What answered, named by the end of a message ended from outside its loop. */
  modelId: string | null;
  modelLabel: string | null;
  modelConnectionLabel: string | null;
  /** `runs.model_credential_id`, carried onto the runner's ledger rows. */
  modelCredentialId: string | null;
  /** Who serves the run's inference (`runs.inference_route`) — decides whether it has a runner ledger row. */
  inferenceRoute: InferenceRoute | null;
  /**
   * Per-1M-token rates snapshotted at kickoff (`runs.model_cost`). The runner
   * reports its own cost, so this is the only platform-side fact from which its
   * ledger row's `pricing_status` can be derived. `null` = the run resolved no
   * pricing (or, for a remote-origin run, no platform model at all).
   */
  modelCost: ModelCost | null;
  /**
   * Raw `runs.integrations_unbound`, parsed only where the remote run's `started` event reads it:
   * this context is also the auth path, which a drifted row must never fail.
   */
  integrationsUnbound: unknown;
}
