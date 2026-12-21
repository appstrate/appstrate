// SPDX-License-Identifier: Apache-2.0

/**
 * The sandbox of a run, as the runs of its tree share it (`start_run`'s `workspace: "shared"`):
 * held in memory, a child's loop running in the process that hosts its parent's. Only the run that
 * started it, its owner, stops it. See `docs/architecture/RUN_TREES.md`, "Shared sandbox".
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

/** How long {@link SharedSandbox.end} waits: for its cancels, and for a lost sandbox's sharers. */
const END_TIMEOUTS = { endMs: 5_000, failMs: 2_000 };

export interface SandboxOwner {
  runId: string;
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
  /** The sandbox `opening` starts; a start its owner's `signal` cut is no failure to share. */
  open(opening: Promise<SandboxSession>, signal: AbortSignal): void;
  /** A sharer's session, once the sandbox started; rejects with the start's failure. */
  attach(run: SandboxAttachment): Promise<SandboxSession>;
  /**
   * Counts `runId` among the sharers until the returned release, called once its terminal is
   * written. Null when the owner is ending: the run is then cancelled.
   */
  join(runId: string): Promise<(() => void) | null>;
  /**
   * The owner's end, before it sweeps `outputs/` and stops the sandbox: no run joins any more, and
   * the living sharers are aborted at once, then waited for. Those of a lost sandbox are first left
   * the time to fail with that loss. Idempotent; never rejects.
   */
  end(): Promise<void>;
}

export function sharedSandbox(owner: SandboxOwner, timeouts = END_TIMEOUTS): SharedSandbox {
  const started = Promise.withResolvers<SandboxSession>();
  started.promise.catch(() => {});
  let session: SandboxSession | undefined;
  let startFailed = false;
  let ending: Promise<void> | undefined;
  const sharers = new Map<string, Promise<void>>();

  const cancel = async (runId: string): Promise<void> => {
    const reason = `Cancelled: the run ${owner.runId}, whose workspace it shares, ended`;
    await cancelRun(runId, reason).catch((err) => {
      logger.warn("shared sandbox: a run sharing it could not be cancelled", {
        runId,
        ownerRunId: owner.runId,
        error: getErrorMessage(err),
      });
    });
  };

  const endSharers = async (): Promise<void> => {
    if (startFailed || session?.lostError()) {
      await bounded(Promise.all(sharers.values()), timeouts.failMs);
    }
    const living = [...sharers.keys()].map(cancel);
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
    async join(runId) {
      if (ending) {
        await cancel(runId);
        return null;
      }
      const { promise: left, resolve } = Promise.withResolvers<void>();
      sharers.set(runId, left);
      return () => {
        sharers.delete(runId);
        resolve();
      };
    },
    end: () => (ending ??= endSharers()),
  };
}

function runnerDifference(a: IntegrationSpawnSpec, b: IntegrationSpawnSpec): string | null {
  const same = (read: (spec: IntegrationSpawnSpec) => unknown) => Bun.deepEquals(read(a), read(b));
  // A credential's value is not compared: a refresh changes it.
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

/**
 * Why the runners of `owner` cannot serve `id` to `child`, or null. Two drafts never meet here:
 * only a launch's `dependency_overrides` selects one, and a child is launched with none.
 */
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

/** Why `child`, given the local integrations it starts with, cannot use `sandbox`, or null. */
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
