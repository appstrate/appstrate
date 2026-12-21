// SPDX-License-Identifier: Apache-2.0

/**
 * The sandbox of a run, as the runs of its tree share it (`start_run`'s `workspace: "shared"`).
 *
 * It belongs to the run that started it (`run-launcher/in-process.ts`), which hands this object to
 * the children it launches through its hosted scope (`run-tree.ts`): a child's loop runs in the
 * process hosting its parent's, so the session is shared in memory. A sharer never starts nor stops
 * the sandbox. The owner ends its sharers ({@link SharedSandbox.end}) before it stops the sandbox.
 */

import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import type { RunSize } from "@appstrate/db/schema";
import type { PublishedIdentities } from "@appstrate/runner-pi";
import { getErrorMessage } from "@appstrate/core/errors";
import { ApiError } from "../../lib/errors.ts";
import { bounded } from "../../lib/bounded.ts";
import { logger } from "../../lib/logger.ts";
import type { ResolvedIntegrationVersionMap } from "../integration-service.ts";
import type { ResolvedAgentResources } from "../run-limits.ts";
import { cancelRun } from "../run-cancel.ts";
import { untilAborted } from "../credential-proxy/mcp-over-proxy.ts";
import type { SandboxAttachment, SandboxSession } from "./sandbox-session.ts";

const END_TIMEOUTS = {
  /** How long the owner's end waits for its sharers to end; the sandbox is then stopped anyway. */
  endMs: 5_000,
  /** How long, before that, an owner whose sandbox was lost lets its sharers fail by themselves. */
  failMs: 2_000,
};

/** What a sandbox is started with, which a run sharing it cannot change. */
export interface SandboxOwner {
  runId: string;
  /** The specs of the runners it starts. */
  specs: readonly IntegrationSpawnSpec[];
  integrationVersions: ResolvedIntegrationVersionMap;
  runSize: RunSize | null;
  resources: ResolvedAgentResources;
}

export interface SharedSandbox {
  readonly owner: SandboxOwner;
  /** What its sharers published out of the workspace: the owner's sweep skips it. */
  readonly published: PublishedIdentities;
  /** False once it did not start, was lost, or its owner is ending. */
  available(): boolean;
  /** The sandbox `opening` starts; `signal` is its owner's: a start it cut is no failure to share. */
  open(opening: Promise<SandboxSession>, signal: AbortSignal): void;
  /** The session of a sharer, once the sandbox has started; rejects with the start's failure. */
  attach(run: SandboxAttachment): Promise<SandboxSession>;
  /**
   * Counts `runId`, launched by `parentRunId`, among the sharers until the returned release, called
   * once its terminal is written. Null when the owner is ending: the run is then cancelled.
   */
  join(runId: string, parentRunId: string): Promise<(() => void) | null>;
  /**
   * Cancels the living sharers, whatever their depth, and waits for them within
   * {@link END_TIMEOUTS}; no run joins any more. They are aborted before this returns its promise,
   * so their end is this cancel even when the wait is cut; when the sandbox itself was lost, they
   * are first left the time to fail with that loss, as the owner does. Idempotent; never rejects.
   */
  end(): Promise<void>;
}

export function sharedSandbox(owner: SandboxOwner, timeouts = END_TIMEOUTS): SharedSandbox {
  const started = Promise.withResolvers<SandboxSession>();
  started.promise.catch(() => {});
  let session: SandboxSession | undefined;
  let startFailed = false;
  let ending: Promise<void> | undefined;
  /** Sharer → its parent, and what settles once it left. */
  const sharers = new Map<string, { parentRunId: string; left: Promise<void> }>();

  const cancel = async (runId: string, parentRunId: string): Promise<void> => {
    const ended =
      parentRunId === owner.runId
        ? `its parent run ${owner.runId} ended`
        : `the run ${owner.runId}, whose workspace it shares, ended`;
    await cancelRun(runId, `Cancelled: ${ended}`).catch((err) => {
      logger.warn("shared sandbox: a run sharing it could not be cancelled", {
        runId,
        ownerRunId: owner.runId,
        error: getErrorMessage(err),
      });
    });
  };

  const endSharers = async (): Promise<void> => {
    if (startFailed || session?.lostError()) {
      const leaving = [...sharers.values()].map(({ left }) => left);
      await bounded(Promise.all(leaving), timeouts.failMs);
    }
    const living = [...sharers].map(([runId, { parentRunId }]) => cancel(runId, parentRunId));
    if ((await bounded(Promise.all(living), timeouts.endMs)) === "timeout") {
      logger.warn("shared sandbox: stopped before every run sharing it had ended", {
        ownerRunId: owner.runId,
        runIds: [...sharers.keys()],
      });
    }
  };

  return {
    owner,
    published: { keys: new Set(), sources: new Map() },
    available: () => !ending && !startFailed && !session?.lostError(),
    open(opening, signal) {
      opening.then(
        (opened) => {
          session = opened;
          started.resolve(opened);
        },
        (err: unknown) => {
          // Cut by its owner's end, which cancels the sharers still waiting here.
          if (signal.aborted) return;
          startFailed = true;
          started.reject(err);
        },
      );
    },
    attach: async (run) => (await untilAborted(started.promise, run.signal)).attach(run),
    async join(runId, parentRunId) {
      if (ending) {
        await cancel(runId, parentRunId);
        return null;
      }
      const { promise: left, resolve } = Promise.withResolvers<void>();
      sharers.set(runId, { parentRunId, left });
      return () => {
        sharers.delete(runId);
        resolve();
      };
    },
    end: () => (ending ??= endSharers()),
  };
}

/** What of a runner's launch differs between two specs of one connection, or null. */
function runnerDifference(a: IntegrationSpawnSpec, b: IntegrationSpawnSpec): string | null {
  const same = (read: (spec: IntegrationSpawnSpec) => unknown) => Bun.deepEquals(read(a), read(b));
  // Values are live credentials, which a refresh changes: only what they are delivered as is read.
  if (!same((spec) => spec.manifest.server)) return "another server";
  if (!same((spec) => spec.workspaceMount)) return "another mount of the workspace";
  if (!same((spec) => [spec.network, spec.egress])) return "other network rules";
  if (!same((spec) => spec.sized)) return "another machine";
  if (
    !same((spec) => [
      Object.keys(spec.spawnEnv).sort(),
      Object.entries(spec.fileMounts ?? {}).map(([path, { mode }]) => `${path} ${mode}`),
      Object.entries(spec.httpDeliveryAuths ?? {}).map(
        ([key, { value: _value, expiresAtEpochMs: _expiry, ...rule }]) => [key, rule],
      ),
    ])
  ) {
    return "another credential delivery";
  }
  if (
    !same(({ connectLogin: login }) =>
      login ? { ...login, inputs: Object.keys(login.inputs).sort() } : undefined,
    )
  ) {
    return "another login";
  }
  return null;
}

/** What `child` holds of `id` that the runner of `owner` does not serve it with, or null. */
function integrationDifference(
  owner: Pick<SandboxOwner, "specs" | "integrationVersions">,
  child: Pick<SandboxOwner, "specs" | "integrationVersions">,
  id: string,
): string | null {
  const of = (specs: readonly IntegrationSpawnSpec[]) =>
    new Map(
      specs
        .filter((s) => s.integrationId === id)
        .map((s) => [s.connection?.id ?? null, s] as const),
    );
  const running = of(owner.specs);
  const wanted = of(child.specs);
  if (running.size === 0) return "it is not running there";
  const has = owner.integrationVersions[id];
  const wants = child.integrationVersions[id];
  if (has?.version !== wants?.version || has?.source !== wants?.source) {
    const name = (v: typeof has) => v?.version ?? v?.source ?? "no version";
    return `it runs there at ${name(has)}, the child run resolves ${name(wants)}`;
  }
  if (running.size !== wanted.size || [...wanted.keys()].some((key) => !running.has(key))) {
    const labels = (specs: Map<string | null, IntegrationSpawnSpec>) =>
      [...specs.values()]
        .map((s) => (s.connection ? `'${s.connection.label}'` : "none"))
        .join(", ");
    return `it runs there with other connections (there: ${labels(running)}; the child run: ${labels(wanted)})`;
  }
  for (const [key, spec] of wanted) {
    const difference = runnerDifference(running.get(key)!, spec);
    if (difference) return `it runs there with ${difference}`;
  }
  return null;
}

/**
 * The refusal of a child sharing `sandbox`, or null. `child` holds the local integrations it starts
 * with: a child with none needs no sandbox. Judged in this order, for each of them:
 *
 * | the sandbox                                                       | verdict  |
 * | ----------------------------------------------------------------- | -------- |
 * | none is offered, it did not start, was lost, its owner is ending  | none     |
 * | does not run the integration                                      | mismatch |
 * | runs it at another version or source                              | mismatch |
 * | runs it bound to another set of connections (a subset, a superset | mismatch |
 * | and none included)                                                |          |
 * | runs it with another server, mount, network, machine grant,       | mismatch |
 * | credential delivery or login                                      |          |
 *
 * Anything else passes: an integration only the sandbox runs is not given to the child, and the
 * tools each run selects are applied by the platform for that run (`exposeReportedTools`).
 */
export function sharedSandboxRefusal(
  sandbox: SharedSandbox | null,
  child: Pick<SandboxOwner, "specs" | "integrationVersions">,
): ApiError | null {
  if (child.specs.length === 0) return null;
  const ids = [...new Set(child.specs.map((spec) => spec.integrationId))];
  if (!sandbox?.available()) {
    return new ApiError({
      status: 409,
      code: "run_tree_no_sandbox_to_share",
      title: "Conflict",
      detail:
        `The child run starts '${ids[0]}' in a sandbox, and this run has none running to share ` +
        'with it: launch it with `workspace: "separate"`, which gives it a sandbox of its own.',
    });
  }
  for (const id of ids) {
    const difference = integrationDifference(sandbox.owner, child, id);
    if (difference) {
      return new ApiError({
        status: 409,
        code: "run_tree_sandbox_mismatch",
        title: "Conflict",
        detail:
          `The child run cannot share this run's sandbox because of '${id}': ${difference}. ` +
          'Launch it with `workspace: "separate"`, which gives it a sandbox of its own.',
      });
    }
  }
  return null;
}
