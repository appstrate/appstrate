// SPDX-License-Identifier: Apache-2.0

/**
 * Run trees (#2742): a run the platform hosts launches child runs with the native `start_run`
 * tool, cancels them with `cancel_run`, is told of the ends of the ones a call did not return,
 * and its forced end cancels the ones still living.
 *
 * The parent is a seeded `running` row whose hosted scope is held as its loop would hold it
 * (`holdRunTreeScope`); every child goes through the real launch services.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";
import { files, runs } from "@appstrate/db/schema";
import { TERMINAL_RUN_STATUSES } from "@appstrate/db/run-status";
import type { TerminalRunStatus } from "@appstrate/core/run-status";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { encrypt } from "@appstrate/connect";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedAgent, seedPublishedVersion, seedRun } from "../../helpers/seed.ts";
import {
  inlineAgentManifest,
  seedDefaultOrgModel,
  waitForRunPipelineSettled,
} from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import {
  cancelOrphanedTreeRuns,
  holdRunTreeScope,
  type HostedRunTreeScope,
} from "../../../src/services/run-tree.ts";
import { watchRunTree, type RunTreeWatch } from "../../../src/services/run-tree-watch.ts";
import { launchChildRun, type ChildRunRequest } from "../../../src/services/run-tree-launch.ts";
import { cancelDescendantRun, childRunResult } from "../../../src/services/run-tree-tools.ts";
import { synthesiseFinalize } from "../../../src/services/run-event-ingestion.ts";
import { appendTranscriptEntry } from "../../../src/services/state/transcript.ts";
import { buildRunTools } from "../../../src/services/run-tools-mcp.ts";
import { platformToolSource } from "../../../src/services/run-loop/tool-sources/platform-source.ts";
import { RUN_TREE_MAX_LIVING_DESCENDANTS } from "../../../src/services/state/runs.ts";
import platformManifest from "../../../../../scripts/system-packages/integration-platform-1.1.0/manifest.json";

getTestApp();

const PLATFORM = "@appstrate/platform";

type RunOverrides = Partial<Parameters<typeof seedRun>[0]>;

async function waitUntil(label: string, check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(25);
  }
}

describe("run trees", () => {
  let ctx: TestContext;
  let restoreSystemPackages: () => void;
  let agentId: string;
  const releases: Array<() => void> = [];

  beforeEach(async () => {
    await truncateAll();
    restoreSystemPackages = await installRuntimeBoundSystemPackages();
    ctx = await createTestContext({ orgSlug: "runtree" });
    await seedDefaultOrgModel(ctx);
    agentId = `@${ctx.org.slug}/child`;
    await seedAgent({ id: agentId, orgId: ctx.orgId, createdBy: ctx.user.id });
    await seedPublishedVersion(agentId, "1.0.0");
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, agentId);
  });

  afterEach(async () => {
    for (const release of releases.splice(0)) release();
    // The seeded parents never run a loop: end them so the launched children settle alone.
    await db
      .update(runs)
      .set({ status: "success", sinkClosedAt: new Date() })
      .where(inArray(runs.status, ["pending", "running"]));
    await waitForRunPipelineSettled();
    restoreSystemPackages();
  });

  /** A living run of the default space, acting for the context's user. */
  function seedLivingRun(overrides: RunOverrides = {}) {
    return seedRun({
      packageId: agentId,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      status: "running",
      // An open sink, as every platform run has: what its finalize closes.
      sinkSecretEncrypted: encrypt("sink-secret"),
      sinkExpiresAt: new Date(Date.now() + 3_600_000),
      ...overrides,
    });
  }

  /** The watch of each hosted parent, and how many times its seat was given back. */
  const watches = new Map<string, RunTreeWatch>();
  const seatWaits = new Map<string, number>();

  /** A seeded run hosted as its loop would host it. */
  async function hostedParent(
    overrides: RunOverrides = {},
    scope: Partial<HostedRunTreeScope> = {},
  ) {
    const parent = await seedLivingRun(overrides);
    const seat = {
      whileWaiting: <T>(work: () => Promise<T>) => {
        seatWaits.set(parent.id, (seatWaits.get(parent.id) ?? 0) + 1);
        return work();
      },
    };
    const children = watchRunTree(
      { id: parent.id, orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
      seat,
    );
    watches.set(parent.id, children);
    releases.push(
      holdRunTreeScope(parent.id, {
        deadlineAt: Date.now() + 600_000,
        skills: new Set(),
        tools: new Map(),
        seat,
        children,
        ...scope,
      }),
      () => children.close(),
    );
    return parent;
  }

  function launch(parentId: string, request: ChildRunRequest, toolCallId = "call_1") {
    return launchChildRun({ runId: parentId, orgId: ctx.orgId, toolCallId }, request);
  }

  async function rowOf(runId: string) {
    const [row] = await db.select().from(runs).where(eq(runs.id, runId));
    return row!;
  }

  async function refusalCode(promise: Promise<unknown>): Promise<string> {
    try {
      await promise;
    } catch (err) {
      return (err as { code: string }).code;
    }
    throw new Error("expected a refusal");
  }

  /** The run tools see of a run. */
  const run = () => ({
    id: "run_x",
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    packageId: agentId,
    userId: ctx.user.id,
    endUserId: null,
  });

  const inline = (manifest: Record<string, unknown> = inlineAgentManifest()): ChildRunRequest => ({
    kind: "inline",
    manifest,
    prompt: "Résume la situation.",
  });

  describe("launch", () => {
    it("launches a named agent as a child of the calling run, in its tree", async () => {
      const parent = await hostedParent();
      const { runId, packageId } = await launch(parent.id, { kind: "agent", packageId: agentId });
      expect(packageId).toBe(agentId);
      const child = await rowOf(runId);
      expect(child).toMatchObject({
        originRunId: parent.id,
        originToolCallId: "call_1",
        rootRunId: parent.id,
        userId: ctx.user.id,
        spaceId: ctx.defaultSpaceId,
        // The organization's model, as the parent's: no member pays.
        payerUserId: null,
        versionRef: "1.0.0",
      });
    });

    it("launches an inline child holding nothing its parent lacks", async () => {
      const parent = await hostedParent();
      const { runId } = await launch(parent.id, inline());
      expect(await rowOf(runId)).toMatchObject({ originRunId: parent.id, rootRunId: parent.id });
    });

    it("joins the root's tree from a child launching in turn (depth > 1)", async () => {
      const root = await seedLivingRun();
      const middle = await hostedParent({ originRunId: root.id, rootRunId: root.id });
      const { runId } = await launch(middle.id, inline());
      expect(await rowOf(runId)).toMatchObject({ originRunId: middle.id, rootRunId: root.id });
    });

    it("refuses a working copy of a named agent", async () => {
      const parent = await hostedParent();
      expect(
        await refusalCode(
          launch(parent.id, { kind: "agent", packageId: agentId, version: "draft" }),
        ),
      ).toBe("invalid_request");
    });

    it("refuses a launch from a run that has ended, or that this process does not host", async () => {
      const ended = await hostedParent({ status: "success" });
      expect(await refusalCode(launch(ended.id, inline()))).toBe("run_tree_parent_ended");
      const elsewhere = await seedLivingRun();
      expect(await refusalCode(launch(elsewhere.id, inline()))).toBe("run_tree_parent_not_hosted");
    });

    it("refuses a child once its parent has no time left, before any row", async () => {
      const parent = await hostedParent({}, { deadlineAt: Date.now() + 500 });
      expect(await refusalCode(launch(parent.id, inline()))).toBe("run_tree_deadline_passed");
      expect(await db.select().from(runs).where(eq(runs.originRunId, parent.id))).toEqual([]);
    });
  });

  describe("an inline child's scope", () => {
    it("refuses an integration its parent does not declare", async () => {
      const parent = await hostedParent();
      expect(
        await refusalCode(launch(parent.id, inline(inlineAgentManifest(["@acme/gmail"])))),
      ).toBe("run_tree_integration_not_held");
    });

    it("refuses a skill its parent does not have", async () => {
      const parent = await hostedParent();
      const manifest = {
        ...inlineAgentManifest(),
        dependencies: { integrations: {}, skills: { "@acme/summarize": "^1.0.0" } },
      };
      expect(await refusalCode(launch(parent.id, inline(manifest)))).toBe(
        "run_tree_skill_not_held",
      );
    });

    /** An inline manifest selecting `tools` of the platform integration. */
    const platformChild = (tools: string[]) => ({
      ...inlineAgentManifest(),
      dependencies: { integrations: { [PLATFORM]: "^1.0.0" } },
      integrations_configuration: { [PLATFORM]: { tools } },
    });

    it("launches a child selecting its parent's tools at its parent's version, and refuses another tool or version", async () => {
      const holdsLog = { tools: new Map([[PLATFORM, new Set(["log"])]]) };
      // A system package resolves to the definition the platform ships.
      const shipped = { [PLATFORM]: { version: null, source: "system" as const } };
      const parent = await hostedParent({ resolvedIntegrationVersions: shipped }, holdsLog);
      const { runId } = await launch(parent.id, inline(platformChild(["log"])));
      expect((await rowOf(runId)).resolvedIntegrationVersions).toEqual(shipped);

      expect(await refusalCode(launch(parent.id, inline(platformChild(["log", "note"]))))).toBe(
        "run_tree_tool_not_held",
      );

      const older = await hostedParent(
        { resolvedIntegrationVersions: { [PLATFORM]: { version: "1.0.0", source: "version" } } },
        holdsLog,
      );
      expect(await refusalCode(launch(older.id, inline(platformChild(["log"]))))).toBe(
        "run_tree_version_mismatch",
      );
    });
  });

  describe("the cap", () => {
    it(`refuses a launch past ${RUN_TREE_MAX_LIVING_DESCENDANTS} living descendants, and admits one once a place frees`, async () => {
      const root = await seedLivingRun();
      const parent = await hostedParent({ originRunId: root.id, rootRunId: root.id });
      const living = [parent];
      for (let i = 1; i < RUN_TREE_MAX_LIVING_DESCENDANTS; i++) {
        living.push(await seedLivingRun({ originRunId: root.id, rootRunId: root.id }));
      }
      expect(await refusalCode(launch(parent.id, inline()))).toBe("run_tree_cap_reached");

      await db.update(runs).set({ status: "failed" }).where(eq(runs.id, living[1]!.id));
      const { runId } = await launch(parent.id, inline());
      expect((await rowOf(runId)).rootRunId).toBe(root.id);
    });

    it("admits two concurrent launches into a tree with one place left only once", async () => {
      const parent = await hostedParent();
      for (let i = 1; i < RUN_TREE_MAX_LIVING_DESCENDANTS; i++) {
        await seedLivingRun({ originRunId: parent.id, rootRunId: parent.id });
      }
      const outcomes = await Promise.allSettled([
        launch(parent.id, inline(), "call_a"),
        launch(parent.id, inline(), "call_b"),
      ]);
      expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
      const refused = outcomes.find((o) => o.status === "rejected") as PromiseRejectedResult;
      expect((refused.reason as { code: string }).code).toBe("run_tree_cap_reached");
    });
  });

  describe("the end of a run", () => {
    const FORCED_ENDS: TerminalRunStatus[] = ["failed", "timeout", "cancelled"];

    async function seedTree() {
      // Usage recorded: a run that reached its model may end `success`.
      const root = await seedLivingRun({ tokenUsage: { input_tokens: 100, output_tokens: 50 } });
      const child = await seedLivingRun({ originRunId: root.id, rootRunId: root.id });
      const grandchild = await seedLivingRun({ originRunId: child.id, rootRunId: root.id });
      const ended = await seedLivingRun({
        originRunId: root.id,
        rootRunId: root.id,
        status: "success",
      });
      // Launched by the root through the MCP server: an origin, no tree.
      const mcpLaunched = await seedLivingRun({ originRunId: root.id });
      return { root, child, grandchild, ended, mcpLaunched };
    }

    for (const status of FORCED_ENDS) {
      it(`cancels its living descendants when it ends ${status}, and nothing outside its tree`, async () => {
        const { root, child, grandchild, ended, mcpLaunched } = await seedTree();

        expect(await synthesiseFinalize(root.id, { status })).toBe(true);
        await waitUntil("the root's descendants to be cancelled", async () => {
          const rows = await db
            .select({ status: runs.status })
            .from(runs)
            .where(inArray(runs.id, [child.id, grandchild.id]));
          return rows.every((row) => row.status === "cancelled");
        });
        expect((await rowOf(ended.id)).status).toBe("success");
        expect((await rowOf(mcpLaunched.id)).status).toBe("running");
        expect((await rowOf(grandchild.id)).error).toContain(child.id);
      });
    }

    it("a success cancels nothing; the watchdog's sweep cancels what outlived its parent", async () => {
      const { root, child, grandchild, mcpLaunched } = await seedTree();
      expect(await synthesiseFinalize(root.id, { status: "success" })).toBe(true);
      // A cancel of the success's would have started with its finalize.
      await Bun.sleep(200);
      expect((await rowOf(child.id)).status).toBe("running");

      expect(await cancelOrphanedTreeRuns()).toBe(1);
      await waitUntil("the orphaned subtree to be cancelled", async () => {
        const rows = await db
          .select({ status: runs.status })
          .from(runs)
          .where(inArray(runs.id, [child.id, grandchild.id]));
        return rows.every((row) => row.status === "cancelled");
      });
      expect((await rowOf(child.id)).error).toContain(root.id);
      expect((await rowOf(mcpLaunched.id)).status).toBe("running");
      expect(await cancelOrphanedTreeRuns()).toBe(0);
    });
  });

  describe("the ends a parent is told", () => {
    const signal = () => new AbortController().signal;

    async function seedOutputFile(runId: string) {
      const id = `file_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
      await db.insert(files).values({
        id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        purpose: "agent_output",
        runId,
        storageKey: `files/${ctx.defaultSpaceId}/${id}/report.md`,
        name: "report.md",
        mime: "text/markdown",
        size: 12,
        sha256: crypto.randomUUID().replace(/-/g, ""),
      });
      return id;
    }

    it("tells a followed child's end once, with its result and its files", async () => {
      const parent = await hostedParent();
      const watch = watches.get(parent.id)!;
      const child = await seedLivingRun({ originRunId: parent.id, rootRunId: parent.id });
      let heard = 0;
      watch.onEnd(() => (heard += 1));
      watch.follow(child.id);
      watch.follow(child.id);
      const fileId = await seedOutputFile(child.id);
      await db
        .update(runs)
        .set({ status: "success", result: { output: { n: 1 } }, sinkClosedAt: new Date() })
        .where(eq(runs.id, child.id));

      const ends = await watch.next(signal());
      expect(heard).toBe(1);
      expect(ends).toHaveLength(1);
      expect(ends![0]).toMatchObject({ runId: child.id, packageId: agentId, status: "success" });
      expect(ends![0]!.payload).toMatchObject({
        id: child.id,
        status: "success",
        done: true,
        result: { output: { n: 1 } },
        files: [{ id: fileId, name: "report.md", uri: `appfile://${fileId}` }],
      });
      expect(watch.take()).toEqual([]);
      expect(await watch.next(signal())).toBeNull();
    });

    it("counts every living descendant, and waits for a grandchild no child is left to tell", async () => {
      const parent = await hostedParent();
      const watch = watches.get(parent.id)!;
      watch.launched();
      const child = await seedLivingRun({
        originRunId: parent.id,
        rootRunId: parent.id,
        status: "failed",
      });
      const grandchild = await seedLivingRun({ originRunId: child.id, rootRunId: parent.id });
      await seedLivingRun({ originRunId: parent.id });
      expect((await watch.living()).map((run) => run.runId)).toEqual([grandchild.id]);

      let settled = false;
      const next = watch.next(signal()).then((ends) => ((settled = true), ends));
      await Bun.sleep(100);
      expect(settled).toBe(false);
      expect(seatWaits.get(parent.id)).toBe(1);
      expect(await synthesiseFinalize(grandchild.id, { status: "cancelled" })).toBe(true);
      expect(await next).toBeNull();
    });

    it("a run that launched nothing reads no tree", async () => {
      const parent = await hostedParent();
      const watch = watches.get(parent.id)!;
      await seedLivingRun({ originRunId: parent.id, rootRunId: parent.id });
      expect(await watch.living()).toEqual([]);
      expect(await watch.next(signal())).toBeNull();
    });

    it("a closed watch tells nothing more and stops waiting", async () => {
      const parent = await hostedParent();
      const watch = watches.get(parent.id)!;
      const child = await seedLivingRun({ originRunId: parent.id, rootRunId: parent.id });
      watch.follow(child.id);
      const next = watch.next(signal());
      await Bun.sleep(50);
      watch.close();
      expect(await next).toBeNull();
      await synthesiseFinalize(child.id, { status: "success" });
      await Bun.sleep(100);
      expect(watch.take()).toEqual([]);
    });
  });

  describe("cancel_run", () => {
    function cancel(callerId: string, runId: string) {
      return cancelDescendantRun(
        { runId: callerId, orgId: ctx.orgId, spaceId: ctx.defaultSpaceId, toolCallId: "call_c" },
        runId,
      );
    }

    it("cancels a living descendant, its own children with it", async () => {
      const root = await seedLivingRun();
      const child = await seedLivingRun({ originRunId: root.id, rootRunId: root.id });
      const grandchild = await seedLivingRun({ originRunId: child.id, rootRunId: root.id });
      const leaf = await seedLivingRun({ originRunId: grandchild.id, rootRunId: root.id });

      expect((await cancel(root.id, grandchild.id)).payload).toEqual({
        id: grandchild.id,
        status: "cancelled",
      });
      await waitUntil(
        "the leaf to be cancelled",
        async () => (await rowOf(leaf.id)).status === "cancelled",
      );
      expect((await rowOf(child.id)).status).toBe("running");
    });

    it("refuses any run that does not descend from the caller", async () => {
      const root = await seedLivingRun();
      const child = await seedLivingRun({ originRunId: root.id, rootRunId: root.id });
      const sibling = await seedLivingRun({ originRunId: root.id, rootRunId: root.id });
      const mcpLaunched = await seedLivingRun({ originRunId: root.id });
      const stranger = await seedLivingRun();

      for (const target of [sibling.id, root.id, mcpLaunched.id, stranger.id, "run_unknown"]) {
        expect(await refusalCode(cancel(child.id, target))).toBe("run_tree_not_descendant");
      }
      expect(await refusalCode(cancel(root.id, mcpLaunched.id))).toBe("run_tree_not_descendant");
      expect((await rowOf(sibling.id)).status).toBe("running");
    });

    it("refuses a descendant that has already ended", async () => {
      const root = await seedLivingRun();
      const done = await seedLivingRun({
        originRunId: root.id,
        rootRunId: root.id,
        status: "failed",
      });
      expect(await refusalCode(cancel(root.id, done.id))).toBe("not_cancellable");
    });
  });

  describe("the tools", () => {
    const announced = (spec: Partial<IntegrationSpawnSpec>) =>
      platformToolSource({
        spec: { integrationId: PLATFORM, ...spec } as unknown as IntegrationSpawnSpec,
        run: run(),
        required: false,
        signal: new AbortController().signal,
      }).announced.map((tool) => tool.descriptor.name);

    it("are in the platform's catalog, but not in its default selection", () => {
      expect(Object.keys(platformManifest.tools_policy)).toEqual(
        expect.arrayContaining(["start_run", "cancel_run"]),
      );
      expect(platformManifest.default_tools).not.toContain("start_run");
      expect(platformManifest.default_tools).not.toContain("cancel_run");
    });

    it("are offered to a hosted run that selects them, unless its space blocks them", () => {
      const selected = announced({ toolAllowlist: ["log", "start_run", "cancel_run"] });
      expect(selected.some((name) => name.endsWith("start_run"))).toBe(true);
      expect(
        announced({ toolAllowlist: platformManifest.default_tools }).some((name) =>
          name.endsWith("start_run"),
        ),
      ).toBe(false);
      const blocked = announced({
        toolAllowlist: ["log", "start_run", "cancel_run"],
        blockedTools: ["start_run"],
      });
      expect(blocked.some((name) => name.endsWith("start_run"))).toBe(false);
      expect(blocked.some((name) => name.endsWith("cancel_run"))).toBe(true);
    });

    it("are never served over a remote run's MCP endpoint", () => {
      const names = buildRunTools(run(), { hosted: false }).map((t) => t.descriptor.name);
      expect(names).not.toContain("start_run");
      expect(names).not.toContain("cancel_run");
      expect(buildRunTools(run(), { hosted: true }).map((t) => t.descriptor.name)).toEqual(
        expect.arrayContaining(["start_run", "cancel_run"]),
      );
    });
  });

  describe("start_run, called by a hosted run's loop", () => {
    /**
     * A parent holding what an inline manifest declares by default: `log` of the platform
     * integration, which `start_run` adds to a manifest that names no integration.
     */
    const platformParent = () =>
      hostedParent(
        { resolvedIntegrationVersions: { [PLATFORM]: { version: null, source: "system" } } },
        { tools: new Map([[PLATFORM, new Set(["log"])]]) },
      );

    async function callStartRun(
      parentId: string,
      args: Record<string, unknown>,
      signal = new AbortController().signal,
    ) {
      const source = platformToolSource({
        spec: {
          integrationId: PLATFORM,
          toolAllowlist: ["start_run"],
        } as unknown as IntegrationSpawnSpec,
        run: { ...run(), id: parentId },
        required: false,
        signal: new AbortController().signal,
      });
      const name = source.announced.find((t) => t.descriptor.name.endsWith("start_run"))!;
      return (await source.call(name.descriptor.name, args, signal, "call_tool")) as {
        structuredContent: Record<string, unknown>;
        isError?: boolean;
      };
    }

    it("returns the launched child at once without waiting", async () => {
      const parent = await platformParent();
      const result = await callStartRun(parent.id, {
        kind: "inline",
        manifest: { display_name: "Child" },
        prompt: "Résume.",
        wait: false,
      });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({ status: "pending", done: false });
      const child = await rowOf(result.structuredContent.id as string);
      expect(child).toMatchObject({ originRunId: parent.id, originToolCallId: "call_tool" });
    });

    it("tells the parent when a child launched without waiting ends", async () => {
      const parent = await platformParent();
      const result = await callStartRun(parent.id, {
        kind: "inline",
        manifest: { display_name: "Child" },
        prompt: "Résume.",
        wait: false,
      });
      const childId = result.structuredContent.id as string;
      expect(seatWaits.get(parent.id) ?? 0).toBe(0);
      const watch = watches.get(parent.id)!;
      expect((await watch.living()).map((run) => run.runId)).toContain(childId);
      await synthesiseFinalize(childId, { status: "cancelled" });
      const ends = await watch.next(new AbortController().signal);
      expect(ends?.map((ended) => ended.runId)).toEqual([childId]);
    });

    it("returns a child it waited for as its result, never as a notice, its slot given back meanwhile", async () => {
      const parent = await platformParent();
      const pending = callStartRun(parent.id, {
        kind: "inline",
        manifest: { display_name: "Child" },
        prompt: "Résume.",
      });
      let childId: string | undefined;
      await waitUntil("the child to exist", async () => {
        [{ id: childId } = { id: undefined }] = await db
          .select({ id: runs.id })
          .from(runs)
          .where(eq(runs.originRunId, parent.id));
        return childId !== undefined;
      });
      await synthesiseFinalize(childId!, { status: "cancelled" });
      const result = await pending;
      expect(result.structuredContent).toMatchObject({ id: childId, done: true });
      expect(seatWaits.get(parent.id)).toBe(1);
      const watch = watches.get(parent.id)!;
      await Bun.sleep(150);
      expect(watch.take()).toEqual([]);
      expect(await watch.next(new AbortController().signal)).toBeNull();
    });

    it("refuses an argument it does not declare, in the MCP start_run's vocabulary", async () => {
      const parent = await hostedParent();
      const result = await callStartRun(parent.id, { kind: "inline", prompt: "x", files: [] });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ code: "unknown_argument" });
    });

    it("reports a launch refusal as the route would answer it", async () => {
      const parent = await hostedParent();
      const result = await callStartRun(parent.id, {
        kind: "agent",
        scope: "@runtree",
        name: "missing",
        wait: false,
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        status: 404,
        body: { code: "agent_not_found" },
      });
    });

    it("stops waiting when the calling run is stopped, the child still running", async () => {
      const parent = await platformParent();
      const stop = new AbortController();
      const started = Date.now();
      const pending = callStartRun(
        parent.id,
        { kind: "inline", manifest: { display_name: "Child" }, prompt: "Résume." },
        stop.signal,
      );
      await waitUntil(
        "the child to exist",
        async () =>
          (await db.select().from(runs).where(eq(runs.originRunId, parent.id))).length > 0,
      );
      stop.abort();
      const result = await pending;
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(result.structuredContent).toHaveProperty("id");
    });
  });

  describe("a child's result", () => {
    it("is its output when it called `output`, else its last assistant message", async () => {
      const withOutput = await seedLivingRun({ status: "success", result: { output: { n: 1 } } });
      expect(
        await childRunResult(ctx.orgId, { id: withOutput.id, result: withOutput.result }),
      ).toEqual({
        output: { n: 1 },
      });

      const talking = await seedLivingRun({ status: "success" });
      for (const content of ["First.", "Done: 3 items."]) {
        await appendTranscriptEntry(
          { orgId: ctx.orgId },
          { runId: talking.id },
          { kind: "message", role: "assistant", parts: [{ type: "text", content }] },
        );
      }
      await appendTranscriptEntry({ orgId: ctx.orgId }, { runId: talking.id }, {
        kind: "message",
        role: "assistant",
        parts: [{ type: "tool_call", id: "c1", name: "log", arguments: {} }],
      } as never);
      expect(await childRunResult(ctx.orgId, { id: talking.id, result: null })).toEqual({
        message: "Done: 3 items.",
      });

      const silent = await seedLivingRun({ status: "failed" });
      expect(await childRunResult(ctx.orgId, { id: silent.id, result: null })).toBeUndefined();
    });
  });

  it("leaves every launched run terminal", async () => {
    const parent = await hostedParent();
    await launch(parent.id, inline());
    await db.update(runs).set({ status: "success" }).where(eq(runs.id, parent.id));
    await waitForRunPipelineSettled();
    const living = await db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.orgId, ctx.orgId), eq(runs.originRunId, parent.id)));
    for (const { id } of living)
      expect(TERMINAL_RUN_STATUSES.has((await rowOf(id)).status)).toBe(true);
  });
});
