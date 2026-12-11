// SPDX-License-Identifier: Apache-2.0

/**
 * A run's containers, network and workspace volume outliving the API process
 * that launched it — against the real Docker daemon (DinD) and the real
 * `runs` table.
 *
 * Teardown of a run belongs to the `finally` of the launcher that created it
 * (`services/run-launcher/pi.ts`). When the API restarts mid-run that launcher
 * is gone: the agent keeps working, finalizes itself through the run sink and
 * exits, and its sidecar stays `running` on the run's network with nobody
 * left to stop it. The daemon-wide sweep cannot take it either — a `running`
 * container carries no proof of which instance owns it.
 *
 * The proof this instance does hold is its own database: a run it records as
 * finished no longer needs anything. That is what the reaper keys on, and what
 * these cases pin — including the three ways the proof is absent.
 */

import { afterEach, beforeEach, expect, it } from "bun:test";
import { describeRequiresDocker } from "../../helpers/tier.ts";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage, seedRun } from "../../helpers/seed.ts";
import { DockerOrchestrator } from "../../../src/services/orchestrator/docker-orchestrator.ts";
import {
  removeContainersByRun,
  removeNetwork,
  removeVolume,
  startContainer,
  waitForExit,
  EXEC_NETWORK_PREFIX,
  WORKSPACE_VOLUME_PREFIX,
} from "../../../src/services/docker.ts";

const DOCKER_URL = "http://localhost:2375";
const IMAGE = "alpine:3.20";
const AGENT = "@test/restart-agent";
const TIMEOUT = 60_000;

const runsToCleanup: string[] = [];

function newRunId(): string {
  const runId = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  runsToCleanup.push(runId);
  return runId;
}

/** A container shaped like the platform's own: its labels, on the run's network. */
async function createRunContainer(
  runId: string,
  role: "agent" | "sidecar",
  cmd: string[],
  binds: string[] = [],
): Promise<string> {
  const res = await fetch(`${DOCKER_URL}/containers/create?name=appstrate-${role}-${runId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      Image: IMAGE,
      Cmd: cmd,
      Labels: {
        "appstrate.managed": "true",
        "appstrate.run": runId,
        "appstrate.adapter": role,
      },
      HostConfig: { NetworkMode: `${EXEC_NETWORK_PREFIX}${runId}`, Binds: binds },
    }),
  });
  expect(res.status).toBe(201);
  const { Id } = (await res.json()) as { Id: string };
  await startContainer(Id);
  return Id;
}

/**
 * What an API restart leaves of a run that then finished on its own: the
 * boundary its launcher created, the agent exited, the sidecar still running.
 */
async function leftBehindByDeadLauncher(runId: string): Promise<void> {
  const launcher = new DockerOrchestrator();
  await launcher.createIsolationBoundary(runId);
  const agent = await createRunContainer(
    runId,
    "agent",
    ["true"],
    [`${WORKSPACE_VOLUME_PREFIX}${runId}:/workspace`],
  );
  await waitForExit(agent);
  await createRunContainer(runId, "sidecar", ["sleep", "600"]);
}

interface Leftovers {
  agent: number;
  sidecar: number;
  network: number;
  volume: number;
}

/** HTTP status of each of the run's resources: 200 while it exists, 404 once gone. */
async function leftovers(runId: string): Promise<Leftovers> {
  const status = async (path: string) => (await fetch(`${DOCKER_URL}${path}`)).status;
  const [agent, sidecar, network, volume] = await Promise.all([
    status(`/containers/appstrate-agent-${runId}/json`),
    status(`/containers/appstrate-sidecar-${runId}/json`),
    status(`/networks/${EXEC_NETWORK_PREFIX}${runId}`),
    status(`/volumes/${WORKSPACE_VOLUME_PREFIX}${runId}`),
  ]);
  return { agent, sidecar, network, volume };
}

const GONE: Leftovers = { agent: 404, sidecar: 404, network: 404, volume: 404 };

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

describeRequiresDocker("resources of a run whose launcher is gone", () => {
  let ctx: TestContext;

  /** A `runs` row of this instance's own database. */
  function seed(runId: string, state: { status: "running" } | { finishedAt: Date }) {
    return seedRun({
      id: runId,
      packageId: AGENT,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      startedAt: minutesAgo(10),
      ...("status" in state
        ? { status: "running" as const }
        : { status: "success" as const, completedAt: state.finishedAt }),
    });
  }

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ email: "restart@test.dev", orgSlug: "restart-org" });
    await seedPackage({ orgId: ctx.orgId, id: AGENT, type: "agent" });
  });

  afterEach(async () => {
    for (const runId of runsToCleanup.splice(0)) {
      await removeContainersByRun(runId);
      await Promise.allSettled([
        removeNetwork(`${EXEC_NETWORK_PREFIX}${runId}`),
        removeVolume(`${WORKSPACE_VOLUME_PREFIX}${runId}`),
      ]);
    }
  });

  it(
    "are reclaimed by a restarted instance's boot sweep once the run has finished",
    async () => {
      const runId = newRunId();
      await seed(runId, { finishedAt: minutesAgo(5) });
      await leftBehindByDeadLauncher(runId);
      expect(await leftovers(runId)).toEqual({
        agent: 200,
        sidecar: 200,
        network: 200,
        volume: 200,
      });

      await new DockerOrchestrator().cleanupOrphans();

      expect(await leftovers(runId)).toEqual(GONE);
    },
    TIMEOUT,
  );

  it(
    "are reclaimed by the periodic reaper, without a restart",
    async () => {
      const runId = newRunId();
      await seed(runId, { finishedAt: minutesAgo(5) });
      await leftBehindByDeadLauncher(runId);

      const reaped = await new DockerOrchestrator().reapFinishedRuns();

      expect(reaped).toEqual({ runs: 1, containers: 2 });
      expect(await leftovers(runId)).toEqual(GONE);
    },
    TIMEOUT,
  );

  it(
    "are left alone while the run is still in flight",
    async () => {
      const runId = newRunId();
      await seed(runId, { status: "running" });
      await leftBehindByDeadLauncher(runId);

      const restarted = new DockerOrchestrator();
      expect(await restarted.reapFinishedRuns()).toEqual({ runs: 0, containers: 0 });
      await restarted.cleanupOrphans();

      // The exited agent is inert residue the state-based sweep takes; the
      // live sidecar, and the network it holds, stay.
      expect(await leftovers(runId)).toMatchObject({ sidecar: 200, network: 200 });
    },
    TIMEOUT,
  );

  it(
    "are left to the launcher while the run has only just finished",
    async () => {
      const runId = newRunId();
      await seed(runId, { finishedAt: new Date() });
      await leftBehindByDeadLauncher(runId);

      expect(await new DockerOrchestrator().reapFinishedRuns()).toEqual({ runs: 0, containers: 0 });
      expect(await leftovers(runId)).toMatchObject({ sidecar: 200, network: 200, volume: 200 });
    },
    TIMEOUT,
  );

  it(
    "are left alone when the run is not in this instance's database",
    async () => {
      // A sibling instance on the same daemon, with a database of its own.
      const runId = newRunId();
      await leftBehindByDeadLauncher(runId);

      const restarted = new DockerOrchestrator();
      expect(await restarted.reapFinishedRuns()).toEqual({ runs: 0, containers: 0 });
      await restarted.cleanupOrphans();

      expect(await leftovers(runId)).toMatchObject({ sidecar: 200, network: 200 });
    },
    TIMEOUT,
  );
});
