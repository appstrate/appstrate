// SPDX-License-Identifier: Apache-2.0

/**
 * Run trees (#2742): a run the platform hosts launches child runs with the native `start_run`
 * tool, cancels them with `cancel_run`, is told of the ends of the ones a call did not return,
 * and its forced end cancels the ones still living.
 *
 * The parent is a seeded `running` row whose hosted scope is held as its loop would hold it
 * (`holdRunTreeScope`); every child goes through the real launch services.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";
import {
  apiKeys,
  auditEvents,
  fileLinks,
  files,
  integrationConnections,
  packages,
  runs,
  spacePackages,
  storageDeletionJobs,
  transcriptEntries,
} from "@appstrate/db/schema";
import { terminalRunStatusValues } from "@appstrate/core/run-status";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import type { ApiAccess } from "@appstrate/core/api-access";
import { transcriptStep } from "@appstrate/afps-runtime/events";
import { emptyRunResult } from "@appstrate/afps-runtime/runner";
import {
  RUN_RESULT_INLINE_MAX_BYTES,
  START_RUN_HOW_TO_ANSWER,
} from "@appstrate/core/start-run-client";
import { fileUri } from "@appstrate/core/file-uri";
import { MAX_SOURCE_BYTES } from "@appstrate/runner-pi/large-result";
import { getTestApp } from "../../helpers/app.ts";
import { assistantOf } from "../../helpers/assistant.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, memberHolding, type TestContext } from "../../helpers/auth.ts";
import {
  seedAgent,
  seedApiKey,
  seedEndUser,
  seedInlineAgent,
  seedOrgModelProviderKey,
  seedPackage,
  seedPublishedVersion,
  seedRun,
  seedSpace,
  seedUpload,
} from "../../helpers/seed.ts";
import { useFakeSandboxBackend } from "../../helpers/fake-sandbox.ts";
import { apiIntegrationManifest, httpHeaderDelivery } from "../../helpers/integration-manifests.ts";
import {
  createOrgModel,
  inlineAgentManifest,
  seedConnectionTestIntegration,
  seedDefaultOrgModel,
  seedIntegrationConnection,
  waitForRunPipelineSettled,
  waitUntil,
} from "../../helpers/run-connection-fixtures.ts";
import { hang, scriptedRuns, scriptModel } from "../../helpers/scripted-model.ts";
import { seedAskingTurn, seedTurn } from "../../helpers/conversation-fixtures.ts";
import { appendAsking, askedCall, seedConversation } from "../../helpers/message-fixtures.ts";
import { seedServedAgent } from "../../helpers/responses-api.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { createFileFromStream } from "../../../src/services/files.ts";
import { runFilePublisher } from "../../../src/services/run-loop/run-file-publisher.ts";
import type { AgentManifest } from "../../../src/types/index.ts";
import { START_RUN_WARNINGS_PHRASE } from "../../../src/lib/launch-warnings-text.ts";
import { getModelProvider } from "../../../src/services/model-providers/registry.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import {
  cancelOrphanedTreeRuns,
  holdRunTreeScope,
  hostedRunTreeScope,
  listOrphanedTreeRuns,
  specApiAccess,
  specTools,
  type HostedRunTreeScope,
} from "../../../src/services/run-tree.ts";
import { watchRunTree, type RunTreeWatch } from "../../../src/services/run-tree-watch.ts";
import { launchChildRun, type ChildRunRequest } from "../../../src/services/run-tree-launch.ts";
import {
  cancelDescendantRun,
  childRunResult,
  readChildFile,
  readChildResultText,
  readChildRun,
  startChildRun,
} from "../../../src/services/run-tree-tools.ts";
import { _setRunLimitsForTesting, initRunLimits } from "../../../src/services/run-limits.ts";
import { readRunApiAccess } from "../../../src/services/run-integration-access.ts";
import { createRunGate, createRunSeat } from "../../../src/services/run-loop/run-gate.ts";
import {
  finalizeRun,
  getRunSinkContext,
  synthesiseFinalize,
} from "../../../src/services/run-event-ingestion.ts";
import { appendTranscriptEntry } from "../../../src/services/state/transcript.ts";
import { buildRunTools } from "../../../src/services/run-tools-mcp.ts";
import { platformToolSource } from "../../../src/services/run-loop/tool-sources/platform-source.ts";
import { RUN_TREE_MAX_LIVING_DESCENDANTS } from "../../../src/services/state/runs.ts";
import platformManifest from "../../../../../scripts/system-packages/integration-platform-1.6.0/manifest.json";

getTestApp();

const PLATFORM = "@appstrate/platform";

type RunOverrides = Partial<Parameters<typeof seedRun>[0]>;

/** Ends a run at its first model request, without a retry. */
const noModel = () => Response.json({ error: { message: "no model here" } }, { status: 400 });

describe("run trees", () => {
  let ctx: TestContext;
  let restoreSystemPackages: () => void;
  let agentId: string;
  let endLaunched: () => void;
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
    // What a test launches lives until it is cancelled or the test ends.
    const { promise: over, resolve } = Promise.withResolvers<void>();
    endLaunched = resolve;
    scriptModel((_, signal) => Promise.race([over.then(noModel), hang(signal)]));
  });

  afterEach(async () => {
    for (const release of releases.splice(0)) release();
    // The seeded parents never run a loop: end them so the launched children settle alone.
    await db
      .update(runs)
      .set({ status: "success", sinkClosedAt: new Date() })
      .where(inArray(runs.status, ["pending", "running"]));
    endLaunched();
  });
  scriptedRuns(() => {
    restoreSystemPackages();
    initRunLimits();
  });

  /** A living run of the default space, acting for the context's user. */
  function seedLivingRun(overrides: RunOverrides = {}) {
    return seedRun({
      packageId: agentId,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      status: "running",
      ...overrides,
    });
  }

  /** The watch of each hosted parent, and how many times its seat was given back. */
  const watches = new Map<string, RunTreeWatch>();
  const seatWaits = new Map<string, number>();

  /** What a loop holds of its run, no child launched. */
  const hostedScope = (scope: Partial<HostedRunTreeScope>): HostedRunTreeScope => ({
    launchedAt: Date.now(),
    deadlineAt: Date.now() + 600_000,
    payerUserId: null,
    integrationVersions: {},
    connections: null,
    skills: new Set(),
    agentSkills: new Map(),
    tools: new Map(),
    apiAccess: new Map(),
    configuration: {},
    seat: { whileWaiting: (work) => work(), heldSince: () => scope.launchedAt ?? Date.now() },
    children: {} as HostedRunTreeScope["children"],
    launchChild: launchChildRun,
    ...scope,
  });

  /** A seeded run hosted as its loop would host it. */
  async function hostedParent(
    overrides: RunOverrides = {},
    scope: Partial<HostedRunTreeScope> = {},
    options: Parameters<typeof watchRunTree>[2] = {},
  ) {
    const parent = await seedLivingRun(overrides);
    const seat = {
      heldSince: () => Date.now(),
      whileWaiting: <T>(work: () => Promise<T>) => {
        seatWaits.set(parent.id, (seatWaits.get(parent.id) ?? 0) + 1);
        return work();
      },
    };
    const children = watchRunTree({ id: parent.id, orgId: ctx.orgId }, seat, options);
    watches.set(parent.id, children);
    const held = hostedScope({
      seat,
      children,
      integrationVersions: overrides.resolvedIntegrationVersions ?? {},
      connections: overrides.resolvedConnections ?? null,
      ...scope,
    });
    releases.push(holdRunTreeScope(parent.id, held), () => children.close());
    return parent;
  }

  /** Follows a seeded child as a `start_run` call that did not return its end would. */
  function follow(watch: RunTreeWatch, childId: string) {
    const child = watch.launch();
    child.launched({ runId: childId, spaceId: ctx.defaultSpaceId, warnings: [] });
    child.settle(false);
  }

  function endRun(runId: string, values: Partial<typeof runs.$inferInsert> = {}) {
    return db
      .update(runs)
      .set({ status: "success", sinkClosedAt: new Date(), ...values })
      .where(eq(runs.id, runId));
  }

  function launch(
    parentId: string,
    request: ChildRunRequest,
    toolCallId = "call_1",
    signal = new AbortController().signal,
  ) {
    return launchChildRun({ runId: parentId, orgId: ctx.orgId, toolCallId }, request, signal);
  }

  const childrenOf = (parentId: string) =>
    db.select().from(runs).where(eq(runs.originRunId, parentId));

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
    ofAssistant: false,
  });

  /** A second model of the organization, which is not its default. */
  async function secondModel(): Promise<string> {
    const key = await seedOrgModelProviderKey({ orgId: ctx.orgId, providerId: "anthropic" });
    const upstream = getModelProvider("anthropic")!.featuredModels[0]!;
    return createOrgModel(ctx.orgId, "Second model", upstream, ctx.user.id, key.configId!);
  }

  const inline = (manifest: Record<string, unknown> = inlineAgentManifest()) => ({
    kind: "inline" as const,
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

    it("a child, named or inline, is paid by who pays its parent's launch, whatever model the parent runs on", async () => {
      const key = await seedOrgModelProviderKey({
        orgId: ctx.orgId,
        providerId: "anthropic",
        ownerUserId: ctx.user.id,
      });
      const modelId = await createOrgModel(
        ctx.orgId,
        "Member model",
        getModelProvider("anthropic")!.featuredModels[0]!,
        ctx.user.id,
        key.configId!,
      );
      await db.update(spacePackages).set({ modelId }).where(eq(spacePackages.packageId, agentId));
      const named = { kind: "agent" as const, packageId: agentId };

      // On the organization's model, the parent's row records no payer.
      const onOrgModel = await hostedParent({}, { payerUserId: ctx.user.id });
      expect(onOrgModel.payerUserId).toBeNull();
      const { runId } = await launch(onOrgModel.id, named);
      expect(await rowOf(runId)).toMatchObject({ payerUserId: ctx.user.id, modelId });

      const onMemberModel = await hostedParent({ modelId }, { payerUserId: ctx.user.id });
      const { runId: inlineId } = await launch(onMemberModel.id, inline());
      expect(await rowOf(inlineId)).toMatchObject({ payerUserId: ctx.user.id, modelId });

      // A launch nobody pays for (a schedule, an API key) gives its children no payer either.
      const unpaid = await hostedParent({ modelId });
      for (const request of [named, inline()]) {
        expect(await refusalCode(launch(unpaid.id, request))).toBe("model_credential_required");
      }
    });

    it("returns what only the built child can tell, as the run routes do", async () => {
      const skill = "@runtree/handbook";
      await seedPackage({ id: skill, type: "skill", orgId: ctx.orgId, createdBy: ctx.user.id });
      await seedPublishedVersion(skill, "1.0.0", {
        content: `---\nname: handbook\ndescription: The handbook.\n---\n${"x".repeat(2_000_000)}`,
      });
      await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, skill);
      const manifest = {
        ...inlineAgentManifest(),
        dependencies: { integrations: {}, skills: { [skill]: "^1.0.0" } },
      };
      const reader = `@${ctx.org.slug}/reader`;
      await seedAgent({ id: reader, orgId: ctx.orgId, createdBy: ctx.user.id });
      await seedPublishedVersion(reader, "1.0.0", { manifest: { ...manifest, name: reader } });
      await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, reader);
      const parent = await hostedParent({}, { skills: new Set([`${skill}@1.0.0`]) });
      for (const request of [{ kind: "agent" as const, packageId: reader }, inline(manifest)]) {
        const { warnings } = await launch(parent.id, request);
        expect(warnings.map(({ code }) => code)).toEqual(["skills_fill_context"]);
      }
    });

    it("joins the root's tree from a child launching in turn (depth > 1)", async () => {
      const root = await seedLivingRun();
      const middle = await hostedParent({ originRunId: root.id, rootRunId: root.id });
      const { runId } = await launch(middle.id, inline());
      expect(await rowOf(runId)).toMatchObject({ originRunId: middle.id, rootRunId: root.id });
    });

    it("launches an inline child for a member, an end-user and an API key that only run agents", async () => {
      const member = await memberHolding(ctx, ["agents:run"]);
      const endUser = await seedEndUser({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
      const key = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: member.user.id,
        scopes: ["agents:run"],
      });
      for (const actor of [
        { userId: member.user.id, endUserId: null, apiKeyId: null },
        { userId: null, endUserId: endUser.id, apiKeyId: null },
        { userId: member.user.id, endUserId: null, apiKeyId: key.id },
      ]) {
        const parent = await hostedParent(actor);
        const { runId } = await launch(parent.id, inline());
        expect(await rowOf(runId)).toMatchObject({ originRunId: parent.id, ...actor });
      }
    });

    it("refuses a child, named or inline, for an actor that cannot run agents", async () => {
      const reader = await memberHolding(ctx, ["agents:read"]);
      const parent = await hostedParent({ userId: reader.user.id });
      expect(await refusalCode(launch(parent.id, inline()))).toBe("forbidden");
      expect(await refusalCode(launch(parent.id, { kind: "agent", packageId: agentId }))).toBe(
        "forbidden",
      );
    });

    it("refuses its own person's assistant, whatever it asks of it", async () => {
      const { packageId, scope } = await assistantOf(ctx);
      const parent = await hostedParent({ spaceId: scope.spaceId });
      const files = [
        await seedUpload(
          { ...ctx, defaultSpaceId: scope.spaceId },
          { name: "notes.txt", text: "Mine" },
        ),
      ];
      const text = "Sum up my day";
      for (const asked of [
        {},
        { message: { text: " " } },
        { message: { text } },
        { message: { text, files } },
        { input: { city: "Paris" } },
        { message: { text }, input: { city: "Paris" } },
      ]) {
        expect(await refusalCode(launch(parent.id, { kind: "agent", packageId, ...asked }))).toBe(
          "assistant_not_launchable_here",
        );
      }
      expect(await childrenOf(parent.id)).toEqual([]);
    });

    it("a named child carries its parent's API key too", async () => {
      const key = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        scopes: ["agents:run"],
      });
      const parent = await hostedParent({ apiKeyId: key.id });
      const { runId } = await launch(parent.id, { kind: "agent", packageId: agentId });
      expect((await rowOf(runId)).apiKeyId).toBe(key.id);
    });

    it("an inline child runs with its parent's size and generation settings", async () => {
      const own = { runSize: "s" as const, generationConfig: { reasoning_level: "low" as const } };
      const parent = await hostedParent(own);
      const { runId } = await launch(parent.id, inline());
      expect(await rowOf(runId)).toMatchObject({ ...own, dependencyOverrides: null });
    });

    it("a child, named or inline, runs on the model and level its launch names", async () => {
      const modelId = await secondModel();
      const parent = await hostedParent({ generationConfig: { reasoning_level: "low" } });
      const generation = { reasoning_level: "high" as const };
      for (const request of [{ kind: "agent" as const, packageId: agentId }, inline()]) {
        const { runId } = await launch(parent.id, { ...request, modelId, generation });
        expect(await rowOf(runId)).toMatchObject({
          modelId,
          generationConfig: generation,
          generationConfigOverride: generation,
        });
      }
    });

    it("refuses a child on an unknown model, naming those its actor may read", async () => {
      const modelId = await secondModel();
      const detailFor = async (overrides: RunOverrides) => {
        const parent = await hostedParent(overrides);
        const refusal = launch(parent.id, { ...inline(), modelId: "gpt-nope" });
        const { code, message } = await refusal.then(
          () => ({ code: "launched", message: "" }),
          (err: { code: string; message: string }) => err,
        );
        expect(code).toBe("not_found");
        return message;
      };
      expect(await detailFor({})).toContain(`${modelId} (Second model)`);
      const endUser = await seedEndUser({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
      const blind = await detailFor({ userId: null, endUserId: endUser.id });
      expect(blind).toContain("Omit `modelId`");
      expect(blind).not.toContain(modelId);
    });

    it("limits the launches of a whole tree, whichever of its runs asks, before any other work", async () => {
      _setRunLimitsForTesting({}, { rate_per_min: 2 });
      const root = await hostedParent();
      const middle = await hostedParent({ originRunId: root.id, rootRunId: root.id });
      await launch(root.id, inline());
      // A refused launch counts: the limit is judged first.
      expect(await refusalCode(launch(middle.id, { kind: "agent", packageId: "@x/none" }))).toBe(
        "agent_not_found",
      );
      const refusal = await launch(middle.id, { kind: "agent", packageId: "@x/none" }).catch(
        (err: unknown) => err,
      );
      expect(refusal).toMatchObject({ code: "run_tree_rate_limited", status: 429 });
      const { retryAfter, message } = refusal as { retryAfter: number; message: string };
      expect(retryAfter).toBeGreaterThan(0);
      expect(message).toContain(`Retry in ${retryAfter}s`);
      const other = await hostedParent();
      await launch(other.id, inline());
    });

    it("refuses `connection_overrides` that are no list of connection ids", async () => {
      const parent = await hostedParent();
      const connectionOverrides = { "@acme/gmail": ["not-a-uuid"] };
      for (const request of [inline(), { kind: "agent" as const, packageId: agentId }]) {
        const refusal = await launch(parent.id, { ...request, connectionOverrides }).catch(
          (err: unknown) => err,
        );
        expect(refusal).toMatchObject({ code: "validation_failed", status: 400 });
        // The id itself, not only a key the agent does not declare.
        expect((refusal as Error).message).toContain("connection_overrides.@acme/gmail[0]");
      }
    });

    it("creates no child once the call is aborted while it launches", async () => {
      const parent = await hostedParent();
      const packagesBefore = await db.$count(packages);
      for (const request of [inline(), { kind: "agent" as const, packageId: agentId }]) {
        const stop = new AbortController();
        const launching = launch(parent.id, request, "call_1", stop.signal);
        stop.abort(new Error("run cancelled"));
        await expect(launching).rejects.toThrow("run cancelled");
      }
      expect(await childrenOf(parent.id)).toEqual([]);
      expect(await db.$count(packages)).toBe(packagesBefore);
    });

    it("refuses a child once its parent's API key would no longer run agents", async () => {
      const seedKey = (scopes: string[], createdBy = ctx.user.id) =>
        seedApiKey({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId, createdBy, scopes });
      const reader = await memberHolding(ctx, ["agents:read"]);
      const endUser = await seedEndUser({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
      const [unscoped, narrowed, revoked, expired] = [
        await seedKey(["agents:read"]),
        await seedKey(["agents:run"], reader.user.id),
        await seedKey(["agents:run"]),
        await seedKey(["agents:run"]),
      ];
      const past = new Date(Date.now() - 1_000);
      await db.update(apiKeys).set({ revokedAt: past }).where(eq(apiKeys.id, revoked.id));
      await db.update(apiKeys).set({ expiresAt: past }).where(eq(apiKeys.id, expired.id));
      for (const key of [unscoped, narrowed, revoked, expired]) {
        for (const actor of [{}, { userId: null, endUserId: endUser.id }]) {
          const parent = await hostedParent({ apiKeyId: key.id, ...actor });
          for (const request of [inline(), { kind: "agent" as const, packageId: agentId }]) {
            expect(await refusalCode(launch(parent.id, request))).toBe("forbidden");
          }
        }
      }
    });

    /** A file `by` (the context's user by default) published from a run of `spaceId`. */
    async function publishedIn(
      spaceId: string,
      by: { userId: string | null; endUserId: string | null } = {
        userId: ctx.user.id,
        endUserId: null,
      },
    ): Promise<string> {
      const producer = await seedLivingRun({ spaceId, status: "success", ...by });
      const { row } = await createFileFromStream(
        { orgId: ctx.orgId, spaceId },
        producer.id,
        by,
        null,
        { name: "report.txt", mime: "text/plain", body: new Blob(["report"]).stream() },
      );
      return row.id;
    }

    it("gives a child a file of another space only when its own parent received it", async () => {
      const elsewhere = await seedSpace({ orgId: ctx.orgId, name: "Team B" });
      const fileId = await publishedIn(elsewhere.id);
      const parent = await hostedParent();
      const other = await hostedParent();
      await db.insert(fileLinks).values({ fileId, consumerRunId: parent.id, orgId: ctx.orgId });
      const withFile = (id: string) => ({ ...inline(), contextFiles: [fileUri(id)] });

      const { runId } = await launch(parent.id, withFile(fileId));
      const consumed = await db.select().from(fileLinks).where(eq(fileLinks.consumerRunId, runId));
      expect(consumed.map((link) => link.fileId)).toEqual([fileId]);

      const refusal = (id: string) =>
        launch(other.id, withFile(id)).then(
          () => null,
          (err: { code: string; status: number }) => ({ code: err.code, status: err.status }),
        );
      const missing = await refusal("file_00000000000000000000");
      expect(missing).toMatchObject({ status: 404 });
      expect(await refusal(fileId)).toEqual(missing);
    });

    it("reads the files of a launch under the scopes of its parent's API key", async () => {
      const endUser = await seedEndUser({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
      const withFile = (id: string) => ({ ...inline(), contextFiles: [fileUri(id)] });
      for (const by of [
        { userId: ctx.user.id, endUserId: null },
        { userId: null, endUserId: endUser.id },
      ]) {
        const fileId = await publishedIn(ctx.defaultSpaceId, by);
        const parentWith = async (scopes: string[]) => {
          const key = await seedApiKey({
            orgId: ctx.orgId,
            spaceId: ctx.defaultSpaceId,
            createdBy: ctx.user.id,
            scopes,
          });
          return hostedParent({ apiKeyId: key.id, ...by });
        };
        const blind = await parentWith(["agents:run"]);
        expect(await refusalCode(launch(blind.id, withFile(fileId)))).toBe("not_found");
        const reader = await parentWith(["agents:run", "files:read"]);
        await launch(reader.id, withFile(fileId));

        // What the parent run itself received or holds asks nothing of the key.
        await db.insert(fileLinks).values({ fileId, consumerRunId: blind.id, orgId: ctx.orgId });
        const { runId: child } = await launch(blind.id, withFile(fileId));
        const publishedBy = async (runId: string) => {
          const { row } = await createFileFromStream(
            { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
            runId,
            by,
            null,
            { name: "own.txt", mime: "text/plain", body: new Blob([runId]).stream() },
          );
          return row.id;
        };
        await launch(blind.id, withFile(await publishedBy(blind.id)));
        // Nor does what a run below it published; another tree's file still does.
        await launch(blind.id, withFile(await publishedBy(child)));
        const elsewhere = await publishedBy((await hostedParent(by)).id);
        expect(await refusalCode(launch(blind.id, withFile(elsewhere)))).toBe("not_found");
      }
    });

    it("gives a child the end-user's own files alone, whatever run read its parent's key holds", async () => {
      const inSpace = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
      const [endUser, other] = [await seedEndUser(inSpace), await seedEndUser(inSpace)];
      const by = { userId: null, endUserId: endUser.id };
      const key = await seedApiKey({
        ...inSpace,
        createdBy: ctx.user.id,
        scopes: ["agents:run", "files:read", "runs:read-all"],
      });
      const withFile = (id: string) => ({ ...inline(), contextFiles: [fileUri(id)] });
      const parent = await hostedParent({ apiKeyId: key.id, ...by });
      await launch(parent.id, withFile(await publishedIn(ctx.defaultSpaceId, by)));
      const theirs = [
        await publishedIn(ctx.defaultSpaceId, { userId: null, endUserId: other.id }),
        await publishedIn(ctx.defaultSpaceId),
      ];
      for (const id of theirs) {
        expect(await refusalCode(launch(parent.id, withFile(id)))).toBe("not_found");
      }
      // The control: the same key naming no end-user reads the files of every run of the space.
      const unnamed = await hostedParent({ apiKeyId: key.id });
      for (const id of theirs) await launch(unnamed.id, withFile(id));
    });

    it("deletes the input files it stored for a child whose launch fails", async () => {
      const contextFiles = [fileUri(await publishedIn(ctx.defaultSpaceId))];
      const parent = await hostedParent();
      const stopped = AbortSignal.abort(new Error("run cancelled"));
      await expect(
        launch(parent.id, { ...inline(), contextFiles }, "call_1", stopped),
      ).rejects.toThrow("run cancelled");
      const deletions = await db
        .select({ reason: storageDeletionJobs.reason })
        .from(storageDeletionJobs);
      expect(deletions).toContainEqual({ reason: "run_workspace_deleted" });
    });

    it("asks a child, named or inline, for the file its agent requires, unless it continues a run", async () => {
      const document = { type: "string", format: "uri", contentMediaType: "text/plain" };
      const input = {
        schema: { type: "object", properties: { document }, required: ["document"] },
      };
      const reader = await seedServedAgent(ctx, "reader", { input, message: null });
      const manifest = { ...inlineAgentManifest(), input };
      const shadow = await seedInlineAgent({
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
        manifest: manifest as unknown as AgentManifest,
        prompt: "Liste.",
      });
      const parent = await hostedParent();
      const given = { document: fileUri(await publishedIn(ctx.defaultSpaceId)) };
      for (const [request, agent] of [
        [{ kind: "agent" as const, packageId: reader }, reader],
        [inline(manifest), shadow],
      ] as const) {
        expect(await refusalCode(launch(parent.id, request))).toBe("validation_failed");
        const { runId } = await launch(parent.id, { ...request, input: given });
        expect(await rowOf(runId)).toMatchObject({ originRunId: parent.id, input: given });
        const { id: previousResponseId } = await seedTurn(ctx, agent, { originRunId: parent.id });
        const next = await launch(parent.id, { ...request, previousResponseId });
        expect((await rowOf(next.runId)).input).toBeNull();
      }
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
      expect(await childrenOf(parent.id)).toEqual([]);
    });

    it("gives an inline child the time its parent has left, unless it states a timeout", async () => {
      const parent = await hostedParent({}, { deadlineAt: Date.now() + 600_000 });
      const timeoutOf = async (manifest: Record<string, unknown>) => {
        const { runId } = await launch(parent.id, inline(manifest));
        const [row] = await db
          .select({ manifest: packages.draftManifest })
          .from(packages)
          .where(eq(packages.id, (await rowOf(runId)).packageId!));
        return (row!.manifest as { timeout?: number }).timeout;
      };
      const { timeout: _timeout, ...untimed } = inlineAgentManifest();
      const given = await timeoutOf(untimed);
      // Its parent's 600 s, less the 10 s its parent keeps to conclude.
      expect(given).toBeLessThanOrEqual(590);
      expect(given).toBeGreaterThan(560);
      expect(await timeoutOf({ ...untimed, timeout: 45 })).toBe(45);
    });
  });

  describe("a child continuing an earlier run", () => {
    const continuing = (previousResponseId: string, packageId = agentId) => ({
      kind: "agent" as const,
      packageId,
      input: { message: "Et ensuite ?" },
      previousResponseId,
    });

    it("joins the conversation of a run its parent's actor reads, whoever launched it", async () => {
      const parent = await hostedParent();
      const opening = await seedTurn(ctx, agentId);
      const answered = await seedTurn(ctx, agentId, {
        previous: opening,
        originRunId: parent.id,
        rootRunId: parent.id,
      });
      const { runId } = await launch(parent.id, continuing(answered.id));
      expect(await rowOf(runId)).toMatchObject({
        previousRunId: answered.id,
        exchangeId: opening.id,
        originRunId: parent.id,
        rootRunId: parent.id,
      });
    });

    it("continues what its actor may, and the runs its parent launched", async () => {
      const member = await memberHolding(ctx, ["agents:run", "runs:read"]);
      const parent = await hostedParent({ userId: member.user.id });
      const own = await seedTurn(ctx, agentId, { userId: member.user.id });
      const launchedByParent = await seedTurn(ctx, agentId, { originRunId: parent.id });
      for (const { id } of [own, launchedByParent]) {
        const { runId } = await launch(parent.id, continuing(id));
        expect((await rowOf(runId)).previousRunId).toBe(id);
      }
      const others = await seedTurn(ctx, agentId);
      const refusal = async (id: string) => {
        const refused = await launch(parent.id, continuing(id)).catch((err: unknown) => err);
        const { status, code, message } = refused as Record<string, unknown>;
        return { status, code, message };
      };
      const missing = await refusal("run_missing");
      expect(missing).toMatchObject({ status: 404, code: "not_found" });
      expect(await refusal(others.id)).toEqual(missing);
      expect(await refusal("run_\u0000")).toEqual(missing);
    });

    const answering = (previousResponseId: string) => ({
      kind: "answer" as const,
      previousResponseId,
      answer: { answers: [{ choices: ["Monthly"] }] },
    });

    it("answers what a run of its parent's exchange was asked, once, and no run of another", async () => {
      const opening = await seedTurn(ctx, agentId);
      const parent = await hostedParent({
        previousRunId: opening.id,
        exchangeId: opening.id,
      });
      const other = await seedTurn(ctx, agentId);
      const by = (origin: { id: string }) =>
        seedAskingTurn(ctx, agentId, { originRunId: origin.id, rootRunId: origin.id });
      for (const asked of [await by(parent), await by(opening)]) {
        expect(await refusalCode(launch(parent.id, continuing(asked.id)))).toBe("answer_required");
        const { runId } = await launch(parent.id, answering(asked.id));
        expect(await rowOf(runId)).toMatchObject({
          previousRunId: asked.id,
          originRunId: parent.id,
          packageId: agentId,
          versionRef: "1.0.0",
        });
        for (const again of [continuing, answering]) {
          expect(await refusalCode(launch(parent.id, again(asked.id)))).toBe(
            "run_already_answered",
          );
        }
      }
      const elsewhere = await seedAskingTurn(ctx, agentId, {
        originChatSessionId: await seedConversation(ctx),
      });
      // Its person's own too: the parent acts for them, and does not answer in their place.
      for (const { id } of [await by(other), elsewhere, await seedAskingTurn(ctx, agentId)]) {
        for (const how of [continuing, answering]) {
          expect(await refusalCode(launch(parent.id, how(id)))).toBe("run_answer_not_yours");
        }
      }
    });

    it("answers by a message the question of an agent that takes one, under the same rule", async () => {
      const taker = await seedServedAgent(ctx, "taker");
      const parent = await hostedParent();
      const say = (previousResponseId: string) =>
        launch(parent.id, {
          kind: "agent",
          packageId: taker,
          message: { text: "Monthly, since January" },
          previousResponseId,
        });
      const by = { originRunId: parent.id, rootRunId: parent.id };
      const asked = await seedAskingTurn(ctx, taker, by);
      expect(await rowOf((await say(asked.id)).runId)).toMatchObject({
        previousRunId: asked.id,
        message: { text: "Monthly, since January", files: [] },
        messageAuthored: false,
      });
      expect(await refusalCode(say(asked.id))).toBe("run_already_answered");
      const another = await seedAskingTurn(ctx, taker);
      expect(await refusalCode(say(another.id))).toBe("run_answer_not_yours");
    });

    it("answers for whoever may continue the run that asked, any other being a missing one", async () => {
      const member = await memberHolding(ctx, ["agents:run", "runs:read"]);
      const parent = await hostedParent({ userId: member.user.id });
      const refusal = async (id: string) => {
        const refused = await launch(parent.id, answering(id)).catch((err: unknown) => err);
        const { status, code, message } = refused as Record<string, unknown>;
        return { status, code, message };
      };
      const missing = await refusal("run_missing");
      expect(missing).toMatchObject({ status: 404, code: "not_found" });
      expect(await refusal((await seedAskingTurn(ctx, agentId)).id)).toEqual(missing);
      const idle = await seedTurn(ctx, agentId, { userId: member.user.id });
      expect(await refusalCode(launch(parent.id, answering(idle.id)))).toBe(
        "run_not_awaiting_answer",
      );
    });

    it("answers under the model and level of the run that asked, its parent's once that model is gone", async () => {
      const modelId = await secondModel();
      const generationConfigOverride = { reasoning_level: "low" as const };
      const parent = await hostedParent();
      const by = { originRunId: parent.id, rootRunId: parent.id, generationConfigOverride };
      const packageId = await seedInlineAgent({
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
        manifest: inlineAgentManifest() as unknown as AgentManifest,
        prompt: "Résume la situation.",
      });
      const kept = await seedAskingTurn(ctx, packageId, { ...by, modelId });
      const gone = await seedAskingTurn(ctx, packageId, { ...by, modelId: crypto.randomUUID() });
      const answers = async (id: string) => rowOf((await launch(parent.id, answering(id))).runId);
      expect(await answers(kept.id)).toMatchObject({
        modelId,
        generationConfigOverride,
      });
      // As any inline child of this parent.
      const plain = await rowOf((await launch(parent.id, inline())).runId);
      expect((await answers(gone.id)).modelId).toBe(plain.modelId);
    });

    it("asks of a member what the launch route asks, but not of the runs its parent launched", async () => {
      const others = await seedTurn(ctx, agentId);
      for (const [held, own, theirs] of [
        [["agents:run", "agents:read"], false, false],
        [["agents:run", "runs:read-all"], true, false],
        [["agents:run", "agents:read", "runs:read-all"], true, true],
      ] as const) {
        const member = await memberHolding(ctx, [...held]);
        const parent = await hostedParent({ userId: member.user.id });
        const mine = await seedTurn(ctx, agentId, { userId: member.user.id });
        const child = await seedTurn(ctx, agentId, { originRunId: parent.id });
        for (const [run, allowed] of [
          [mine, own],
          [others, theirs],
          [child, true],
        ] as const) {
          const launching = launch(parent.id, continuing(run.id));
          if (allowed) await launching;
          else expect(await refusalCode(launching)).toBe("not_found");
        }
      }
    });

    it("lets an end user launched without a key continue its own runs", async () => {
      const inSpace = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
      const [endUser, other] = [await seedEndUser(inSpace), await seedEndUser(inSpace)];
      const by = { userId: null, endUserId: endUser.id };
      const parent = await hostedParent(by);
      const own = await seedTurn(ctx, agentId, by);
      const child = await seedTurn(ctx, agentId, { ...by, originRunId: parent.id });
      for (const { id } of [own, child]) await launch(parent.id, continuing(id));
      const theirs = await seedTurn(ctx, agentId, { userId: null, endUserId: other.id });
      for (const { id } of [theirs, await seedTurn(ctx, agentId)]) {
        expect(await refusalCode(launch(parent.id, continuing(id)))).toBe("not_found");
      }
    });

    it("continues the end-user's own runs alone, whatever run read its parent's key holds", async () => {
      const inSpace = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
      const [endUser, other] = [await seedEndUser(inSpace), await seedEndUser(inSpace)];
      const by = { userId: null, endUserId: endUser.id };
      const key = await seedApiKey({
        ...inSpace,
        createdBy: ctx.user.id,
        scopes: ["agents:run", "agents:read", "runs:read-all"],
      });
      const parent = await hostedParent({ apiKeyId: key.id, ...by });
      const own = await seedTurn(ctx, agentId, by);
      const child = await seedTurn(ctx, agentId, { ...by, originRunId: parent.id });
      for (const { id } of [own, child]) await launch(parent.id, continuing(id));
      const theirs = [
        await seedTurn(ctx, agentId, { userId: null, endUserId: other.id }),
        await seedTurn(ctx, agentId),
      ];
      for (const { id } of theirs) {
        expect(await refusalCode(launch(parent.id, continuing(id)))).toBe("not_found");
      }
      // The control: the same key naming no end-user continues any run of the space.
      const unnamed = await hostedParent({ apiKeyId: key.id });
      for (const { id } of theirs) await launch(unnamed.id, continuing(id));
    });

    it("is given back the files its parent may hand it, and no other", async () => {
      // Holds no `files:read`: the parent hands on what its own tree published, and that alone.
      const member = await memberHolding(ctx, ["agents:run", "runs:read"]);
      const by = { userId: member.user.id, endUserId: null };
      const parent = await hostedParent(by);
      const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
      for (const [origin, given] of [
        [{ originRunId: parent.id, rootRunId: parent.id }, true],
        [{}, false],
      ] as const) {
        const turn = await seedTurn(ctx, agentId, { ...by, ...origin });
        const { row } = await createFileFromStream(scope, turn.id, by, agentId, {
          name: "report.txt",
          mime: "text/plain",
          body: new Blob(["report"]).stream(),
        });
        const { runId } = await launch(parent.id, continuing(turn.id));
        const links = await db.select().from(fileLinks).where(eq(fileLinks.consumerRunId, runId));
        expect(links.map(({ fileId }) => fileId)).toEqual(given ? [row.id] : []);
        const consumed = await db
          .select({ after: auditEvents.after })
          .from(auditEvents)
          .where(and(eq(auditEvents.action, "file.consumed"), eq(auditEvents.resourceId, row.id)));
        expect(consumed).toEqual(
          given ? [{ after: { runId, fileSpaceId: ctx.defaultSpaceId, givenBack: true } }] : [],
        );
      }
    });

    it("is refused as the launch route refuses it, before any row", async () => {
      const parent = await hostedParent();
      const otherAgent = `@${ctx.org.slug}/other`;
      await seedAgent({ id: otherAgent, orgId: ctx.orgId, createdBy: ctx.user.id });
      const refused: [string, string][] = [
        [(await seedTurn(ctx, otherAgent)).id, "previous_run_agent_mismatch"],
        [parent.id, "previous_run_not_finished"],
        [
          (await seedTurn(ctx, agentId, { versionRef: "0.9.0" })).id,
          "previous_run_version_mismatch",
        ],
        [
          (await seedTurn(ctx, agentId, { taskStored: false })).id,
          "previous_run_context_unavailable",
        ],
      ];
      for (const [id, code] of refused) {
        expect(await refusalCode(launch(parent.id, continuing(id)))).toBe(code);
      }
      expect(await childrenOf(parent.id)).toHaveLength(0);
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

      // Named without its tools, the integration comes with the parent's, not with its defaults.
      const { integrations_configuration: _tools, ...named } = platformChild([]);
      expect((await launch(parent.id, inline(named))).runId).toBeString();

      const older = await hostedParent(
        { resolvedIntegrationVersions: { [PLATFORM]: { version: "1.0.0", source: "version" } } },
        holdsLog,
      );
      expect(await refusalCode(launch(older.id, inline(platformChild(["log"]))))).toBe(
        "run_tree_version_mismatch",
      );
    });

    it("is judged by the run that answers it, which may hold less than the one that launched it", async () => {
      const shipped = { [PLATFORM]: { version: null, source: "system" as const } };
      const holding = (...tools: string[]) => ({ tools: new Map([[PLATFORM, new Set(tools)]]) });
      const opening = await hostedParent(
        { resolvedIntegrationVersions: shipped, exchangeId: null },
        holding("log", "note"),
      );
      await db.update(runs).set({ exchangeId: opening.id }).where(eq(runs.id, opening.id));
      const { runId } = await launch(opening.id, inline(platformChild(["log", "note"])));
      await appendTranscriptEntry(ctx, { runId }, { kind: "message", role: "user", parts: [] });
      await appendAsking(ctx, runId, [askedCall("call_q", { question: "Lequel ?" })]);
      await endRun(runId, { status: "input_required" });
      const later = {
        previousRunId: opening.id,
        exchangeId: opening.id,
        resolvedIntegrationVersions: shipped,
      };
      const answering = {
        kind: "answer" as const,
        previousResponseId: runId,
        answer: { answers: [{ text: "Le premier" }] },
      };
      const narrower = await hostedParent(later, holding("log"));
      expect(await refusalCode(launch(narrower.id, answering))).toBe("run_tree_tool_not_held");
      expect(await childrenOf(narrower.id)).toEqual([]);
      // Refused, it left the question open.
      const { runId: next } = await launch(
        (await hostedParent(later, holding("log", "note"))).id,
        answering,
      );
      expect((await rowOf(next)).previousRunId).toBe(runId);
    });

    it("refuses a connection its parent is not bound to, and binds the parent's when none is named", async () => {
      const NOTES = "@acme/notes";
      await seedConnectionTestIntegration(ctx, NOTES);
      const mine = await seedIntegrationConnection(ctx, NOTES);
      const other = await seedIntegrationConnection(ctx, NOTES);
      const parent = await hostedParent(
        {
          resolvedIntegrationVersions: { [NOTES]: { version: "1.0.0", source: "version" } },
          resolvedConnections: {
            [NOTES]: [
              { connectionId: mine, source: "run_override", label: "Mine", accountId: "a" },
            ],
          },
        },
        { tools: new Map([[NOTES, new Set(["search"])]]) },
      );
      const child = {
        ...inline(inlineAgentManifest([NOTES])),
        workspace: "separate" as const,
      };
      const sandbox = useFakeSandboxBackend({ tools: { [NOTES]: [{ name: "search" }] } });
      try {
        const foreign = { ...child, connectionOverrides: { [NOTES]: [other] } };
        expect(await refusalCode(launch(parent.id, foreign))).toBe("run_tree_connection_not_held");
        expect(await childrenOf(parent.id)).toEqual([]);

        const { runId } = await launch(parent.id, child);
        const bound = (await rowOf(runId)).resolvedConnections?.[NOTES];
        expect(bound?.map((connection) => connection.connectionId)).toEqual([mine]);
        await endRun(parent.id);
        endLaunched();
        await waitForRunPipelineSettled();
      } finally {
        sandbox.close();
      }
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
    async function seedTree() {
      const root = await seedLivingRun();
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

    for (const status of terminalRunStatusValues) {
      it(`cancels its living descendants when it ends ${status}, and nothing outside its tree`, async () => {
        const { root, child, grandchild, ended, mcpLaunched } = await seedTree();

        const run = (await getRunSinkContext(root.id))!;
        const usage = { input_tokens: 100, output_tokens: 50 };
        expect(await finalizeRun({ run, result: { ...emptyRunResult(), status, usage } })).toBe(
          true,
        );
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

    it("the watchdog's sweep cancels what outlived its parent", async () => {
      const { root, child, grandchild, mcpLaunched } = await seedTree();
      // The parent's process died between its end and the cancel of its children.
      await db
        .update(runs)
        .set({ status: "failed", sinkClosedAt: new Date() })
        .where(eq(runs.id, root.id));

      const orphans = await listOrphanedTreeRuns(db, 10);
      expect(orphans.map(({ id }) => id)).toEqual([child.id]);
      await cancelOrphanedTreeRuns(orphans);
      expect((await rowOf(child.id)).status).toBe("cancelled");
      await waitUntil("the orphaned subtree to be cancelled", async () => {
        const rows = await db
          .select({ status: runs.status })
          .from(runs)
          .where(inArray(runs.id, [child.id, grandchild.id]));
        return rows.every((row) => row.status === "cancelled");
      });
      expect((await rowOf(child.id)).error).toContain(root.id);
      expect((await rowOf(mcpLaunched.id)).status).toBe("running");
      expect(await listOrphanedTreeRuns(db, 10)).toEqual([]);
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
      const child = await seedLivingRun({
        originRunId: parent.id,
        rootRunId: parent.id,
        agentName: "Count the invoices",
      });
      let heard = 0;
      watch.onEnd(() => (heard += 1));
      follow(watch, child.id);
      const fileId = await seedOutputFile(child.id);
      await db
        .update(runs)
        .set({ status: "success", result: { output: { n: 1 } }, sinkClosedAt: new Date() })
        .where(eq(runs.id, child.id));

      const ends = (await watch.next(signal()))?.ends;
      expect(heard).toBe(1);
      expect(ends).toHaveLength(1);
      expect(ends![0]).toMatchObject({ runId: child.id, packageId: agentId, status: "success" });
      expect(ends![0]!.name).toBe("Count the invoices");
      expect(ends![0]!.payload).toMatchObject({
        id: child.id,
        status: "success",
        done: true,
        result: { output: { n: 1 } },
        files: [{ id: fileId, name: "report.md", uri: `appfile://${fileId}` }],
      });
      // Open until the model received it: a second read finds it again.
      expect(await watch.open()).toEqual([{ runId: child.id, packageId: agentId }]);
      expect(await watch.next(signal())).toEqual({ ends: ends!, alerts: [] });
      watch.told(ends!);
      expect(await watch.open()).toEqual([]);
      expect(await watch.next(signal())).toBeNull();
    });

    it("a launch is open from before it starts, and no more once it failed", async () => {
      const parent = await hostedParent();
      const watch = watches.get(parent.id)!;
      const child = watch.launch();
      expect(await watch.open()).toEqual([{ runId: null, packageId: null }]);
      child.settle(false);
      expect(await watch.open()).toEqual([]);
    });

    it("counts a run created by a launch still in flight once", async () => {
      const parent = await hostedParent();
      const watch = watches.get(parent.id)!;
      const child = watch.launch();
      const row = await seedLivingRun({ originRunId: parent.id, rootRunId: parent.id });
      expect(await watch.open()).toEqual([{ runId: null, packageId: null }]);
      child.launched({ runId: row.id, spaceId: ctx.defaultSpaceId, warnings: [] });
      expect(await watch.open()).toEqual([{ runId: row.id, packageId: agentId }]);
    });

    it("tells the end of a child whose launch failed after its run was created", async () => {
      const parent = await hostedParent();
      const watch = watches.get(parent.id)!;
      const lost = watch.launch();
      const row = await seedLivingRun({ originRunId: parent.id, rootRunId: parent.id });
      lost.settle(false);
      expect(await watch.open()).toEqual([{ runId: row.id, packageId: agentId }]);
      const next = watch.next(signal());
      await endRun(row.id);
      expect((await next)?.ends.map((end) => end.runId)).toEqual([row.id]);
    });

    it("a read that fails once loses no end and does not fail the parent", async () => {
      let failures = 0;
      const failed = new Set<string>();
      const parent = await hostedParent(
        {},
        {},
        {
          // Every read fails the first time it is tried.
          read: async (query) => {
            const key = query.toString();
            if (!failed.has(key)) {
              failed.add(key);
              failures += 1;
              throw new Error("connection reset");
            }
            return query();
          },
          sleep: async () => {},
        },
      );
      const watch = watches.get(parent.id)!;
      const child = await seedLivingRun({ originRunId: parent.id, rootRunId: parent.id });
      follow(watch, child.id);
      const next = watch.next(signal());
      await endRun(child.id, { result: { output: { n: 1 } } });
      expect((await next)?.ends[0]).toMatchObject({ runId: child.id, status: "success" });
      // The tree's read, and the end's.
      expect(failures).toBe(2);
    });

    it("an end that cannot be read is told as one, after a bounded number of tries", async () => {
      let tries = 0;
      let down = false;
      const parent = await hostedParent(
        {},
        {},
        {
          read: async (query) => {
            if (!down) return query();
            tries += 1;
            throw new Error("connection refused");
          },
          sleep: async () => {},
        },
      );
      const watch = watches.get(parent.id)!;
      const child = await seedLivingRun({ originRunId: parent.id, rootRunId: parent.id });
      follow(watch, child.id);
      const heard = new Promise<void>((resolve) => watch.onEnd(resolve));
      down = true;
      await endRun(child.id);
      await heard;
      expect(tries).toBe(6);
      expect(watch.ends()).toMatchObject([
        { runId: child.id, status: null, payload: { done: true } },
      ]);
      expect(watch.ends()[0]!.payload.error).toContain("could not be read");
      // The tree cannot be read either: the wait ends with the failure, not in silence.
      watch.told(watch.ends());
      await expect(watch.next(signal())).rejects.toThrow("connection refused");
    });

    /** A parent waiting on `child`, stopped in the read of the tree its wait starts with. */
    async function waitingInRead() {
      const held: Array<() => void> = [];
      const parent = await hostedParent(
        {},
        {},
        {
          read: async (query) => {
            const result = await query();
            await new Promise<void>((resolve) => held.push(resolve));
            return result;
          },
        },
      );
      const watch = watches.get(parent.id)!;
      const row = await seedLivingRun({ originRunId: parent.id, rootRunId: parent.id });
      const child = watch.launch();
      child.launched({ runId: row.id, spaceId: ctx.defaultSpaceId, warnings: [] });
      const next = watch.next(signal());
      const nextRead = async () => {
        await waitUntil("a read", async () => held.length > 0);
        return held.shift()!;
      };
      // The first read finds the child open, the second starts the wait.
      (await nextRead())();
      return { row, child, next, nextRead, finishRead: await nextRead(), held };
    }

    it("tells a child that ended during its read of the tree", async () => {
      const { row, child, next, nextRead, finishRead } = await waitingInRead();
      child.settle(false);
      await endRun(row.id);
      (await nextRead())();
      await Bun.sleep(20);
      finishRead();
      expect((await next)?.ends.map((end) => end.runId)).toEqual([row.id]);
    });

    it("misses no change, however close to the end of its read it comes", async () => {
      for (let lag = 0; lag <= 10; lag++) {
        const { child, next, finishRead, held } = await waitingInRead();
        const drain = setInterval(() => held.shift()?.(), 5);
        finishRead();
        for (let i = 0; i < lag; i++) await Promise.resolve();
        // Its call returned the child's end: nothing is left to wait for.
        child.settle(true);
        const missed = Bun.sleep(2_000).then(() => "missed");
        expect({ lag, ends: await Promise.race([next, missed]) }).toEqual({ lag, ends: null });
        clearInterval(drain);
      }
    });

    it("a run gone while followed is told as ended", async () => {
      const parent = await hostedParent();
      const watch = watches.get(parent.id)!;
      const child = await seedLivingRun({ originRunId: parent.id, rootRunId: parent.id });
      follow(watch, child.id);
      const next = watch.next(signal());
      await db.delete(runs).where(eq(runs.id, child.id));
      expect((await next)?.ends[0]).toMatchObject({ runId: child.id, status: null });
    });

    it("takes the slot back only for an end, not for a deeper descendant's", async () => {
      const parent = await seedLivingRun();
      let reacquired = 0;
      const gate = createRunGate({ max: () => 1, holdDeadline: async () => true });
      const loop = signal();
      const seat = createRunSeat(
        {
          reacquire: (stop) => {
            reacquired += 1;
            return gate.reacquire(stop);
          },
        },
        await gate.acquire(parent.id, loop),
        loop,
      );
      const watch = watchRunTree({ id: parent.id, orgId: ctx.orgId }, seat);
      releases.push(() => watch.close());
      const child = await seedLivingRun({ originRunId: parent.id, rootRunId: parent.id });
      const grandchild = await seedLivingRun({ originRunId: child.id, rootRunId: parent.id });
      follow(watch, child.id);
      const next = watch.next(signal());
      await Bun.sleep(100);
      await endRun(grandchild.id);
      await Bun.sleep(200);
      expect(reacquired).toBe(0);
      expect(gate.stats()).toMatchObject({ active: 0 });
      await endRun(child.id);
      expect((await next)?.ends.map((end) => end.runId)).toEqual([child.id]);
      expect(reacquired).toBe(1);
    });

    it("the wait's own stop ends it at once while the gate is full", async () => {
      const parent = await seedLivingRun();
      const gate = createRunGate({ max: () => 1, holdDeadline: async () => true });
      const loop = signal();
      const seat = createRunSeat(gate, await gate.acquire(parent.id, loop), loop);
      const watch = watchRunTree({ id: parent.id, orgId: ctx.orgId }, seat);
      releases.push(() => watch.close());
      const child = await seedLivingRun({ originRunId: parent.id, rootRunId: parent.id });
      follow(watch, child.id);
      const stop = new AbortController();
      const next = watch.next(stop.signal);
      const childSlot = await gate.acquire(child.id, signal());
      const stoppedAt = Date.now();
      stop.abort(new Error("run timeout"));
      expect(await next).toBeNull();
      expect(Date.now() - stoppedAt).toBeLessThan(1_000);
      childSlot.release();
      expect(gate.stats()).toMatchObject({ active: 0, waiting: 0 });
    });

    it("counts every living descendant, and waits for a grandchild no child is left to tell", async () => {
      const parent = await hostedParent();
      const watch = watches.get(parent.id)!;
      watch.launch().settle(false);
      const child = await seedLivingRun({
        originRunId: parent.id,
        rootRunId: parent.id,
        status: "failed",
      });
      const grandchild = await seedLivingRun({ originRunId: child.id, rootRunId: parent.id });
      await seedLivingRun({ originRunId: parent.id });
      expect((await watch.open()).map((run) => run.runId)).toEqual([grandchild.id]);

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
      expect(await watch.open()).toEqual([]);
      expect(await watch.next(signal())).toBeNull();
    });

    it("a closed watch tells nothing more and stops waiting", async () => {
      const parent = await hostedParent();
      const watch = watches.get(parent.id)!;
      const child = await seedLivingRun({ originRunId: parent.id, rootRunId: parent.id });
      follow(watch, child.id);
      const next = watch.next(signal());
      await Bun.sleep(50);
      watch.close();
      expect(await next).toBeNull();
      await synthesiseFinalize(child.id, { status: "success" });
      await Bun.sleep(100);
      expect(watch.ends()).toEqual([]);
    });
  });

  describe("the alerts a waiting parent is told", () => {
    const minutes = (count: number) => count * 60_000;
    const signal = () => new AbortController().signal;
    const settled = () => Bun.sleep(150);
    /** The read of where a child stands, among those the watch makes. */
    const isLook = (query: () => Promise<unknown>) => query.toString().includes("Progress");
    const { now } = Date;
    let clock: { mockRestore(): void } | undefined;
    /** Sets the clock `ms` off the real time, until the test ends. */
    const shiftClock = (ms: number) => {
      clock?.mockRestore();
      clock = spyOn(Date, "now").mockImplementation(() => now.call(Date) + ms);
    };
    afterEach(() => clock?.mockRestore());

    /** A parent, its watch, and the timer armed while it waits. */
    async function watchedParent(
      options: Parameters<typeof watchRunTree>[2] = {},
      scope: Partial<HostedRunTreeScope> = {},
    ) {
      const timer: { armed: { ms: number; ring: () => void } | null } = { armed: null };
      const alarm = (ms: number, ring: () => void) => {
        const armed = { ms, ring };
        timer.armed = armed;
        return () => {
          if (timer.armed === armed) timer.armed = null;
        };
      };
      const parent = await hostedParent({}, scope, { alarm, ...options });
      const watch = watches.get(parent.id)!;
      const armedMs = async () => {
        await waitUntil("a timer", async () => timer.armed !== null, 3_000);
        return timer.armed!.ms;
      };
      return { parent, watch, timer, armedMs };
    }

    /**
     * A living child of `parentId`, whose loop started `age` ms ago with `left` ms to run: by
     * default to the deadline its parent gives any child, which needs no alert.
     */
    async function hostedChild(
      parentId: string,
      {
        age = 0,
        left = 589_000,
        seat,
      }: { age?: number; left?: number; seat?: HostedRunTreeScope["seat"] } = {},
    ) {
      const child = await seedLivingRun({
        originRunId: parentId,
        rootRunId: parentId,
        agentName: "Audit billing",
      });
      const now = Date.now();
      const host = () =>
        releases.push(
          holdRunTreeScope(
            child.id,
            hostedScope({
              launchedAt: now - age,
              deadlineAt: now + left,
              ...(seat ? { seat } : {}),
            }),
          ),
        );
      return { child, host };
    }

    async function recordAt(runId: string, at: number) {
      const id = await appendTranscriptEntry(
        { orgId: ctx.orgId },
        { runId },
        transcriptStep("log", "info", { message: "Reading the invoices." }),
      );
      await db
        .update(transcriptEntries)
        .set({ createdAt: new Date(at) })
        .where(eq(transcriptEntries.id, id));
    }

    it("alerts once about a child silent for five minutes, which stays open", async () => {
      const { parent, watch, timer } = await watchedParent();
      let heard = 0;
      watch.onEnd(() => (heard += 1));
      const { child, host } = await hostedChild(parent.id, { age: minutes(7) });
      await recordAt(child.id, Date.now() - minutes(6));
      host();
      follow(watch, child.id);
      const news = await watch.next(signal());
      expect(news).toMatchObject({
        ends: [],
        alerts: [
          {
            runId: child.id,
            name: "Audit billing",
            packageId: agentId,
            status: "running",
            reason: "silent",
            progress: [{ id: child.id, log: [{ message: "Reading the invoices." }] }],
          },
        ],
      });
      const [alert] = news!.alerts;
      expect(alert!.seconds).toBeWithin(360, 380);
      expect(alert!.progress[0]).toHaveProperty("remaining_seconds");
      // A working loop hears of ends alone.
      expect(heard).toBe(0);

      // Never looked at again, and its end is told as any other.
      const next = watch.next(signal());
      await settled();
      expect(timer.armed).toBeNull();
      await endRun(child.id);
      expect(await next).toMatchObject({ ends: [{ runId: child.id }], alerts: [] });
    });

    it("looks at no child while its parent works, and at a due one as soon as it waits", async () => {
      let looks = 0;
      const { parent, watch, timer } = await watchedParent({
        read: (query) => {
          if (isLook(query)) looks += 1;
          return query();
        },
      });
      const { child, host } = await hostedChild(parent.id, { age: minutes(6) });
      host();
      follow(watch, child.id);
      await settled();
      expect([looks, timer.armed]).toEqual([0, null]);
      expect((await watch.next(signal()))?.alerts).toMatchObject([{ runId: child.id }]);
      expect(looks).toBe(1);
    });

    it("counts the silence from the last entry, or from the start of the loop", async () => {
      const { parent, watch, armedMs } = await watchedParent();
      const { child, host } = await hostedChild(parent.id, { age: minutes(5) });
      await recordAt(child.id, Date.now() - minutes(2));
      host();
      follow(watch, child.id);
      void watch.next(signal());
      expect(await armedMs()).toBeWithin(minutes(2.9), minutes(3) + 1);
    });

    it("looks at no child before its loop starts", async () => {
      const { parent, watch, timer, armedMs } = await watchedParent();
      const { child, host } = await hostedChild(parent.id);
      follow(watch, child.id);
      void watch.next(signal());
      await settled();
      expect(timer.armed).toBeNull();
      host();
      expect(await armedMs()).toBeWithin(minutes(4.9), minutes(5) + 1);
    });

    it("does not take for silence the wait of a child for its own children", async () => {
      const { parent, watch, armedMs } = await watchedParent();
      const { child, host } = await hostedChild(parent.id, { age: minutes(6) });
      await seedLivingRun({ originRunId: child.id, rootRunId: parent.id });
      host();
      follow(watch, child.id);
      void watch.next(signal());
      expect(await armedMs()).toBeWithin(minutes(4.9), minutes(5) + 1);
    });

    it("counts the silence of a child from when it takes its slot back", async () => {
      const gate = createRunGate({ max: () => 1, holdDeadline: async () => true });
      shiftClock(-minutes(8));
      const seat = createRunSeat(gate, await gate.acquire("run_child", signal()), signal());
      shiftClock(0);
      const { parent, watch, timer, armedMs } = await watchedParent();
      const { child, host } = await hostedChild(parent.id, { age: minutes(8), seat });
      await recordAt(child.id, Date.now() - minutes(7));
      host();
      follow(watch, child.id);
      // The run it waited for has ended, and another run took the only slot.
      const other = Promise.withResolvers<Awaited<ReturnType<typeof gate.acquire>>>();
      const regained = seat.whileWaiting(async () => {
        other.resolve(await gate.acquire("run_other", signal()));
      }, signal());
      const otherSlot = await other.promise;
      await waitUntil("the child to queue", async () => gate.stats().waiting === 1);

      const next = watch.next(signal());
      expect(await armedMs()).toBeWithin(minutes(4.9), minutes(5) + 1);
      shiftClock(minutes(4));
      otherSlot.release();
      await regained;
      shiftClock(minutes(6));
      const { ring } = timer.armed!;
      timer.armed = null;
      ring();
      // Two of its five minutes are gone.
      expect(await armedMs()).toBeWithin(minutes(2.9), minutes(3) + 1);
      shiftClock(minutes(9.1));
      timer.armed!.ring();
      const [alert] = (await next)!.alerts;
      expect(alert).toMatchObject({ runId: child.id, reason: "silent" });
      expect(alert!.seconds).toBeWithin(300, 312);
      seat.release();
    });

    it("alerts when a tenth of the child's own time is left, unless its parent's bounds it", async () => {
      const { parent, watch, timer, armedMs } = await watchedParent();
      const bounded = await hostedChild(parent.id);
      bounded.host();
      follow(watch, bounded.child.id);
      const stop = new AbortController();
      void watch.next(stop.signal);
      expect(await armedMs()).toBeWithin(minutes(4.9), minutes(5) + 1);

      const own = await hostedChild(parent.id, { left: 100_000 });
      own.host();
      timer.armed = null;
      follow(watch, own.child.id);
      expect(await armedMs()).toBeWithin(89_000, 90_001);
      stop.abort();

      const late = await hostedChild(parent.id, { age: 95_000, left: 5_000 });
      await recordAt(late.child.id, Date.now());
      late.host();
      follow(watch, late.child.id);
      const { alerts } = (await watch.next(signal()))!;
      expect(alerts).toMatchObject([{ runId: late.child.id, reason: "deadline" }]);
      expect(alerts[0]!.seconds).toBeWithin(3, 6);
    });

    it("tells two children due at once together, each once", async () => {
      const { parent, watch, timer } = await watchedParent();
      const due = await Promise.all([1, 2].map(() => hostedChild(parent.id, { age: minutes(6) })));
      for (const { child, host } of due) {
        host();
        follow(watch, child.id);
      }
      const { alerts } = (await watch.next(signal()))!;
      expect(alerts.map(({ runId }) => runId)).toEqual(due.map(({ child }) => child.id));
      void watch.next(signal());
      await settled();
      expect(timer.armed).toBeNull();
    });

    it("alerts of no child that ended, was cancelled, or whose watch stopped during the look", async () => {
      for (const over of ["ended", "cancelled", "closed", "aborted"] as const) {
        const looking = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        const { parent, watch } = await watchedParent({
          read: async (query) => {
            const result = await query();
            if (isLook(query)) {
              looking.resolve();
              await finish.promise;
            }
            return result;
          },
        });
        const { child, host } = await hostedChild(parent.id, { age: minutes(6) });
        host();
        follow(watch, child.id);
        const stop = new AbortController();
        const next = watch.next(stop.signal);
        await looking.promise;
        if (over === "ended") {
          await endRun(child.id);
          await waitUntil("the end", async () => watch.ends().length === 1);
        }
        if (over === "cancelled") {
          await watch.cancel(child.id, async () => {
            await endRun(child.id, { status: "cancelled" });
            return true;
          });
        }
        if (over === "closed") watch.close();
        if (over === "aborted") stop.abort();
        // A stopped wait does not wait for the read.
        if (over === "ended" || over === "cancelled") finish.resolve();
        const news = await next;
        finish.resolve();
        if (over === "ended") {
          expect(news).toMatchObject({ ends: [{ runId: child.id }], alerts: [] });
        } else expect({ over, news }).toEqual({ over, news: null });
      }
    });

    it("says nothing of a child that recorded while its parent waited for its slot", async () => {
      const gate = createRunGate({ max: () => 1, holdDeadline: async () => true });
      const seat = createRunSeat(gate, await gate.acquire("run_parent", signal()), signal());
      const parent = await seedLivingRun();
      const watch = watchRunTree({ id: parent.id, orgId: ctx.orgId }, seat);
      releases.push(
        holdRunTreeScope(parent.id, hostedScope({ seat, children: watch })),
        () => watch.close(),
        () => seat.release(),
      );
      const { child, host } = await hostedChild(parent.id, { age: minutes(6) });
      follow(watch, child.id);
      let told = false;
      const next = watch.next(signal()).then((news) => ((told = true), news));
      const childSlot = await gate.acquire(child.id, signal());
      // Due while the only slot is the child's: the parent queues for it.
      host();
      await waitUntil("the parent to queue", async () => gate.stats().waiting === 1);
      await recordAt(child.id, Date.now());
      childSlot.release();
      await waitUntil("the parent to wait again", async () => gate.stats().active === 0);
      expect(told).toBe(false);
      await endRun(child.id);
      expect(await next).toMatchObject({ ends: [{ runId: child.id }], alerts: [] });
    });

    it("a failed look is no alert and no end: it is taken again 15 s later, past the deadline mark too", async () => {
      let down = true;
      const { parent, watch, timer, armedMs } = await watchedParent({
        read: (query) =>
          down && isLook(query) ? Promise.reject(new Error("connection refused")) : query(),
        sleep: async () => {},
      });
      // A tenth of its 440 seconds was left 4 seconds ago.
      const { child, host } = await hostedChild(parent.id, { age: 400_000, left: 40_000 });
      host();
      follow(watch, child.id);
      const next = watch.next(signal());
      expect(await armedMs()).toBeWithin(14_000, 15_001);
      down = false;
      shiftClock(15_000);
      timer.armed!.ring();
      expect(await next).toMatchObject({
        ends: [],
        alerts: [{ runId: child.id, reason: "deadline" }],
      });
    });

    it("gives an end already known at once while the look at another child fails", async () => {
      const { parent, watch } = await watchedParent({
        read: (query) =>
          isLook(query) ? Promise.reject(new Error("connection refused")) : query(),
        // A read tried again would hold the end back for good.
        sleep: () => new Promise(() => {}),
      });
      const ended = await hostedChild(parent.id);
      follow(watch, ended.child.id);
      await endRun(ended.child.id);
      await waitUntil("the end", async () => watch.ends().length === 1);
      const due = await hostedChild(parent.id, { age: minutes(6) });
      due.host();
      follow(watch, due.child.id);
      const news = await Promise.race([
        watch.next(signal()),
        Bun.sleep(1_000).then(() => "held back"),
      ]);
      expect(news).toMatchObject({ ends: [{ runId: ended.child.id }], alerts: [] });
    });

    it("alerts of no child whose row has ended, its end not read yet", async () => {
      for (const due of [{ age: minutes(6) }, { age: 95_000, left: 5_000 }]) {
        const read = Promise.withResolvers<void>();
        const { parent, watch, armedMs } = await watchedParent({
          read: async (query) => {
            if (query.toString().includes("readChildRun")) await read.promise;
            return query();
          },
        });
        const { child, host } = await hostedChild(parent.id, due);
        host();
        follow(watch, child.id);
        await endRun(child.id);
        const next = watch.next(signal());
        expect(await armedMs()).toBeWithin(minutes(4.9), minutes(5) + 1);
        read.resolve();
        expect(await next).toMatchObject({ ends: [{ runId: child.id }], alerts: [] });
      }
    });
  });

  describe("cancel_run", () => {
    function cancel(callerId: string, runId: string) {
      return cancelDescendantRun(
        {
          runId: callerId,
          orgId: ctx.orgId,
          actor: { type: "user", id: ctx.user.id },
        },
        runId,
      );
    }

    it("cancels a living descendant, its own children with it", async () => {
      const root = await hostedParent();
      const child = await seedLivingRun({ originRunId: root.id, rootRunId: root.id });
      const grandchild = await seedLivingRun({ originRunId: child.id, rootRunId: root.id });
      const leaf = await seedLivingRun({ originRunId: grandchild.id, rootRunId: root.id });

      expect(await cancel(root.id, grandchild.id)).toEqual({
        id: grandchild.id,
        status: "cancelled",
      });
      const audited = await db
        .select()
        .from(auditEvents)
        .where(
          and(eq(auditEvents.action, "run.cancelled"), eq(auditEvents.resourceId, grandchild.id)),
        );
      expect(audited).toMatchObject([{ actorType: "user", actorId: ctx.user.id }]);
      await waitUntil(
        "the leaf to be cancelled",
        async () => (await rowOf(leaf.id)).status === "cancelled",
      );
      expect((await rowOf(child.id)).status).toBe("running");
    });

    /** A hosted parent following one child, and what its loop heard ready at each end. */
    async function followedChild() {
      const parent = await hostedParent();
      const watch = watches.get(parent.id)!;
      const child = await seedLivingRun({ originRunId: parent.id, rootRunId: parent.id });
      const heard: string[] = [];
      watch.onEnd(() => heard.push(...watch.ends().map((end) => end.runId)));
      follow(watch, child.id);
      return { parent, watch, child, heard };
    }

    it("tells by its return the end it caused: no notice, and nothing left to wait for", async () => {
      const { parent, watch, child, heard } = await followedChild();
      await cancel(parent.id, child.id);
      expect(await watch.open()).toEqual([]);
      expect(await watch.next(new AbortController().signal)).toBeNull();
      await Bun.sleep(150);
      expect(heard).toEqual([]);
      expect(watch.ends()).toEqual([]);
    });

    it("holds the end back until it is known whether the cancel caused it", async () => {
      for (const closed of [true, false]) {
        const { watch, child, heard } = await followedChild();
        const outcome = await watch.cancel(child.id, async () => {
          await endRun(child.id, { status: closed ? "cancelled" : "success" });
          await Bun.sleep(150);
          expect(watch.ends()).toEqual([]);
          return closed;
        });
        expect(outcome).toBe(closed);
        expect(heard).toEqual(closed ? [] : [child.id]);
        expect(watch.ends().map((end) => end.runId)).toEqual(closed ? [] : [child.id]);
      }
    });

    it("leaves to be told the end of a child it did not close", async () => {
      const { parent, watch, child } = await followedChild();
      await endRun(child.id);
      expect(await refusalCode(cancel(parent.id, child.id))).toBe("not_cancellable");
      const ends = (await watch.next(new AbortController().signal))?.ends;
      expect(ends).toMatchObject([{ runId: child.id, status: "success" }]);
    });

    it("keeps the run open for the descendants of the child it closed", async () => {
      const { parent, watch, child } = await followedChild();
      const grandchild = await seedLivingRun({ originRunId: child.id, rootRunId: parent.id });
      await watch.cancel(child.id, async () => {
        await endRun(child.id, { status: "cancelled" });
        return true;
      });
      expect((await watch.open()).map((run) => run.runId)).toEqual([grandchild.id]);
      const next = watch.next(new AbortController().signal);
      await synthesiseFinalize(grandchild.id, { status: "cancelled" });
      expect(await next).toBeNull();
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
        namedSpaces: false,
        required: false,
        finishResult: async () => ({ content: [], details: undefined }),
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
        namedSpaces: false,
        required: false,
        finishResult: async () => ({ content: [], details: undefined }),
        signal: new AbortController().signal,
      });
      const name = source.announced.find((t) => t.descriptor.name.endsWith("start_run"))!;
      return (await source.call(name.descriptor.name, args, signal, "call_tool")) as {
        structuredContent: Record<string, unknown>;
        isError?: boolean;
      };
    }

    it("returns the launched child at once without waiting", async () => {
      const parent = await hostedParent();
      const result = await callStartRun(parent.id, {
        kind: "inline",
        manifest: { display_name: "Child" },
        prompt: "Résume.",
        wait: false,
      });
      expect(result.isError).toBeUndefined();
      const { message } = result.structuredContent;
      expect(result.structuredContent).toMatchObject({
        status: "pending",
        done: false,
        message: expect.stringContaining("end your turn with one short sentence and no tool call"),
      });
      const child = await rowOf(result.structuredContent.id as string);
      expect(child).toMatchObject({ originRunId: parent.id, originToolCallId: "call_tool" });
      expect(message).toContain(
        `\`read_resource\` with the uri \`appstrate://run-result/${child.id}\``,
      );
    });

    it("stores what PostgreSQL refuses of a child's text as U+FFFD, named or inline", async () => {
      const parent = await hostedParent();
      const raw = "a\u0000b\uD800";
      const safe = "a\uFFFDb\uFFFD";
      const [scope, name] = agentId.split("/");
      for (const target of [
        { kind: "agent", scope, name },
        { kind: "inline", manifest: { display_name: raw }, prompt: raw },
      ]) {
        const result = await callStartRun(parent.id, {
          ...target,
          input: { note: raw },
          wait: false,
        });
        expect(result.isError, JSON.stringify(result)).toBeUndefined();
        const child = await rowOf(result.structuredContent.id as string);
        expect(child.input).toEqual({ note: safe });
        if (target.kind === "agent") continue;
        const [shadow] = await db.select().from(packages).where(eq(packages.id, child.packageId!));
        expect(shadow).toMatchObject({ draftManifest: { display_name: safe }, draftContent: safe });
      }
    });

    it("continues an earlier run of a named agent, and an inline run with an inline child", async () => {
      const parent = await hostedParent();
      const { id: previous } = await seedTurn(ctx, agentId, { originRunId: parent.id });
      const continuing = { previous_response_id: previous, wait: false };
      const [scope, name] = agentId.split("/");
      const result = await callStartRun(parent.id, { kind: "agent", scope, name, ...continuing });
      expect(result.isError).toBeUndefined();
      expect(await rowOf(result.structuredContent.id as string)).toMatchObject({
        previousRunId: previous,
        exchangeId: previous,
      });
      const inline = (previousId: string) =>
        callStartRun(parent.id, {
          kind: "inline",
          manifest: { display_name: "Child" },
          prompt: "Résume.",
          previous_response_id: previousId,
          wait: false,
        });
      expect(await inline(previous)).toMatchObject({
        isError: true,
        structuredContent: { code: "previous_run_agent_mismatch" },
      });
      const shadow = await seedInlineAgent({
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
        manifest: inlineAgentManifest() as unknown as AgentManifest,
        prompt: "Liste.",
      });
      const { id: earlier } = await seedTurn(ctx, shadow, { originRunId: parent.id });
      const child = await inline(earlier);
      expect(child.isError).toBeUndefined();
      expect(await rowOf(child.structuredContent.id as string)).toMatchObject({
        previousRunId: earlier,
        exchangeId: earlier,
        originRunId: parent.id,
      });
    });

    it("tells the parent when a child launched without waiting ends", async () => {
      const parent = await hostedParent();
      const result = await callStartRun(parent.id, {
        kind: "inline",
        manifest: { display_name: "Child" },
        prompt: "Résume.",
        wait: false,
      });
      const childId = result.structuredContent.id as string;
      expect(seatWaits.get(parent.id) ?? 0).toBe(0);
      const watch = watches.get(parent.id)!;
      expect((await watch.open()).map((run) => run.runId)).toContain(childId);
      await synthesiseFinalize(childId, { status: "cancelled" });
      const ends = (await watch.next(new AbortController().signal))?.ends;
      expect(ends?.map((ended) => ended.runId)).toEqual([childId]);
    });

    it("returns a child it waited for as its result, never as a notice, its slot given back meanwhile", async () => {
      const parent = await hostedParent();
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
      expect(result.structuredContent).not.toHaveProperty("message");
      expect(seatWaits.get(parent.id)).toBe(1);
      const watch = watches.get(parent.id)!;
      await Bun.sleep(150);
      expect(watch.ends()).toEqual([]);
      expect(await watch.next(new AbortController().signal)).toBeNull();
    });

    it("returns the cancelled child to the call waiting for it when another call cancels it", async () => {
      const parent = await hostedParent();
      const pending = callStartRun(parent.id, {
        kind: "inline",
        manifest: { display_name: "Child" },
        prompt: "Résume.",
      });
      await waitUntil("the call to wait", async () => seatWaits.get(parent.id) === 1);
      const [child] = await childrenOf(parent.id);
      const caller = { runId: parent.id, orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
      await cancelDescendantRun({ ...caller, actor: null }, child!.id);
      expect(await pending).toMatchObject({
        isError: true,
        structuredContent: { id: child!.id, status: "cancelled", done: true },
      });
      const watch = watches.get(parent.id)!;
      expect(await watch.next(new AbortController().signal)).toBeNull();
    });

    it("returns a child that ended on a question with what it asks, which is no error", async () => {
      const asking = { question: "Quel pays ?", choices: [{ label: "France" }] };
      const parent = await hostedParent();
      const pending = callStartRun(parent.id, {
        kind: "inline",
        manifest: { display_name: "Child" },
        prompt: "Résume.",
      });
      await waitUntil("the call to wait", async () => seatWaits.get(parent.id) === 1);
      const [child] = await childrenOf(parent.id);
      await appendAsking(ctx, child!.id, [askedCall("call_q", asking)]);
      await endRun(child!.id, { status: "input_required" });
      const result = await pending;
      expect(result.isError).toBeUndefined();
      const payload = {
        id: child!.id,
        status: "input_required",
        done: true,
        question: { questions: [asking], how_to_answer: START_RUN_HOW_TO_ANSWER },
      };
      expect(result.structuredContent).toMatchObject(payload);
      // Its result address gives the same, where a child with neither says that it has none.
      const text = await readChildResultText(ctx.orgId, parent.id, child!.id);
      expect(JSON.parse(text!)).toMatchObject(payload);
    });

    describe("a child that starts without an integration it declares", () => {
      const NOTES = "@acme/notes";
      const LEAN = "@runtree/lean";
      const warned = (payload: Record<string, unknown>) =>
        (payload.warnings as { field: string; code: string }[]).map(({ field, code }) => [
          field,
          code,
        ]);
      const field = `integrations.${NOTES}`;
      let parent: Awaited<ReturnType<typeof hostedParent>>;

      beforeEach(async () => {
        await seedConnectionTestIntegration(ctx, NOTES);
        const manifest = { ...inlineAgentManifest([NOTES]), name: LEAN, version: "1.0.0" };
        await seedAgent({ id: LEAN, orgId: ctx.orgId, createdBy: ctx.user.id });
        await seedPublishedVersion(LEAN, "1.0.0", { manifest });
        await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, LEAN);
        parent = await hostedParent(
          {
            resolvedIntegrationVersions: { [NOTES]: { version: "1.0.0", source: "version" } },
            resolvedConnections: { [NOTES]: [] },
          },
          { tools: new Map([[NOTES, new Set(["search"])]]) },
        );
      });

      const named = { kind: "agent", scope: "@runtree", name: "lean" };
      const composed = {
        kind: "inline",
        manifest: inlineAgentManifest([NOTES]),
        prompt: "Résume.",
      };

      it("is returned at once with the launch's warnings, and told of its end with them", async () => {
        // An inline child is imposed the empty set its parent is bound to.
        for (const [request, code] of [
          [named, "not_connected"],
          [composed, "integration_unbound"],
        ] as const) {
          const { structuredContent } = await callStartRun(parent.id, { ...request, wait: false });
          expect(structuredContent.done).toBe(false);
          expect(warned(structuredContent)).toEqual([[field, code]]);
          const childId = structuredContent.id as string;
          await synthesiseFinalize(childId, { status: "cancelled" });
          const watch = watches.get(parent.id)!;
          const ends = (await watch.next(new AbortController().signal))?.ends;
          expect(ends?.map((end) => [end.runId, end.payload.done])).toEqual([[childId, true]]);
          expect(warned(ends![0]!.payload)).toEqual([[field, code]]);
          watch.told(ends!);
        }
      });

      it("is returned once waited for with the launch's warnings", async () => {
        const pending = callStartRun(parent.id, named);
        await waitUntil("the call to wait", async () => seatWaits.get(parent.id) === 1);
        const [child] = await childrenOf(parent.id);
        await synthesiseFinalize(child!.id, { status: "cancelled" });
        const { structuredContent } = await pending;
        expect(structuredContent.done).toBe(true);
        expect(warned(structuredContent)).toEqual([[field, "not_connected"]]);
      });
    });

    it("says `warnings: []` for a child that lacks nothing", async () => {
      const parent = await hostedParent();
      const result = await callStartRun(parent.id, {
        kind: "agent",
        scope: "@runtree",
        name: "child",
        wait: false,
      });
      expect(result.structuredContent.warnings).toEqual([]);
    });

    it("describes the launch warnings in the MCP start_run's words", () => {
      const { description } = buildRunTools(run(), { hosted: true }).find(
        (tool) => tool.descriptor.name === "start_run",
      )!.descriptor;
      expect(description).toContain(START_RUN_WARNINGS_PHRASE);
    });

    it("holds the run open while the launch is in flight", async () => {
      const parent = await hostedParent();
      const watch = watches.get(parent.id)!;
      const started = startChildRun(
        { runId: parent.id, orgId: ctx.orgId, spaceId: ctx.defaultSpaceId, toolCallId: "call_1" },
        { kind: "inline", manifest: { display_name: "Child" }, prompt: "Résume.", wait: false },
        { namedSpaces: false, signal: new AbortController().signal },
      );
      expect(await watch.open()).toEqual([{ runId: null, packageId: null }]);
      const childId = (await started).payload.id as string;
      expect((await watch.open()).map((run) => run.runId)).toEqual([childId]);
    });

    it("tells the end of a child whose waiting call failed", async () => {
      const parent = await hostedParent();
      const watch = watches.get(parent.id)!;
      const hosted = hostedRunTreeScope(parent.id)!;
      hosted.seat = {
        ...hosted.seat,
        whileWaiting: async () => {
          throw new Error("connection reset");
        },
      };
      const call = callStartRun(parent.id, {
        kind: "inline",
        manifest: { display_name: "Child" },
        prompt: "Résume.",
      });
      await call.catch(() => {});
      const [child] = await watch.open();
      expect(child?.runId).toStartWith("run_");
      const heard = new Promise<void>((resolve) => watch.onEnd(resolve));
      await synthesiseFinalize(child!.runId!, { status: "cancelled" });
      await heard;
      expect(watch.ends().map((end) => end.runId)).toEqual([child!.runId!]);
    });

    it("refuses an argument it does not declare, in the MCP start_run's vocabulary", async () => {
      const parent = await hostedParent();
      const result = await callStartRun(parent.id, { kind: "inline", prompt: "x", files: [] });
      expect(result.isError).toBe(true);
      expect(Object.keys(result.structuredContent).sort()).toEqual(["code", "error"]);
      expect(result.structuredContent.code).toBe("unknown_argument");
      // This tool's own arguments among those it accepts.
      expect(result.structuredContent.error).toContain("`workspace`, `wait`");
    });

    it("reports a launch refusal by its code and its prose", async () => {
      const parent = await hostedParent();
      const result = await callStartRun(parent.id, {
        kind: "agent",
        scope: "@runtree",
        name: "missing",
        wait: false,
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({
        code: "agent_not_found",
        error: "Agent '@runtree/missing' not found in this run's space",
      });
    });

    it("stops waiting when the calling run is stopped, the child still running", async () => {
      const parent = await hostedParent();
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

      // A child's end starts a turn: what was said before it is not the last turn's answer.
      await appendTranscriptEntry(
        { orgId: ctx.orgId },
        { runId: talking.id },
        transcriptStep("child_run_ended", "info", { message: "ended", runs: [], living: 0 }),
      );
      expect(await childRunResult(ctx.orgId, { id: talking.id, result: null })).toBeUndefined();
      await appendTranscriptEntry(
        { orgId: ctx.orgId },
        { runId: talking.id },
        { kind: "message", role: "assistant", parts: [{ type: "text", content: "All done." }] },
      );
      expect(await childRunResult(ctx.orgId, { id: talking.id, result: null })).toEqual({
        message: "All done.",
      });
      // An alert starts one too.
      await appendTranscriptEntry(
        { orgId: ctx.orgId },
        { runId: talking.id },
        transcriptStep("child_run_alert", "warn", { message: "silent", reason: "silent", run: {} }),
      );
      expect(await childRunResult(ctx.orgId, { id: talking.id, result: null })).toBeUndefined();

      const silent = await seedLivingRun({ status: "failed" });
      expect(await childRunResult(ctx.orgId, { id: silent.id, result: null })).toBeUndefined();
    });
  });

  it("a result cut for size says how its parent reads the rest, and only its parent does", async () => {
    const parent = await seedLivingRun();
    const output = { text: "x".repeat(RUN_RESULT_INLINE_MAX_BYTES) };
    const ended = { status: "success" as const, result: { output } };
    const child = await seedLivingRun({ originRunId: parent.id, rootRunId: parent.id, ...ended });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const message = (await readChildRun(scope, child.id))!.payload.message;
    expect(message).toContain(
      `\`read_resource\` with the uri \`appstrate://run-result/${child.id}\``,
    );
    expect(message).not.toContain("getRun");
    const whole = await readChildResultText(ctx.orgId, parent.id, child.id);
    expect(JSON.parse(whole!)).toEqual({ output });

    const sibling = await seedLivingRun({ originRunId: parent.id, rootRunId: parent.id });
    const mcpLaunched = await seedLivingRun({ originRunId: parent.id, ...ended });
    expect(await readChildResultText(ctx.orgId, sibling.id, child.id)).toBeNull();
    // Nothing of a run outside its descendants is told, a living one's status included.
    expect(await readChildResultText(ctx.orgId, child.id, sibling.id)).toBeNull();
    expect(await readChildResultText(ctx.orgId, parent.id, mcpLaunched.id)).toBeNull();
    expect(await readChildResultText(ctx.orgId, parent.id, "run_unknown")).toBeNull();
  });

  it("a living child's address says where it stands, marked as no result", async () => {
    const parent = await seedLivingRun();
    const tree = { rootRunId: parent.id };
    const child = await seedLivingRun({ originRunId: parent.id, ...tree, agentName: "Audit" });
    const grandchild = await seedLivingRun({ originRunId: child.id, ...tree });
    await appendTranscriptEntry(
      { orgId: ctx.orgId },
      { runId: child.id },
      transcriptStep("log", "info", { message: "Two services read out of five." }),
    );
    releases.push(holdRunTreeScope(child.id, hostedScope({ deadlineAt: Date.now() + 120_500 })));
    const text = (await readChildResultText(ctx.orgId, parent.id, child.id))!;
    const standing = JSON.parse(text);
    expect(standing).toMatchObject({
      id: child.id,
      status: "running",
      done: false,
      runs: [
        {
          id: child.id,
          agent_name: "Audit",
          log: [{ level: "info", message: "Two services read out of five." }],
        },
        { id: grandchild.id, origin_run_id: child.id },
      ],
      omitted_runs: 0,
    });
    expect(standing.message).toContain("a message brings it to you when it ends");
    expect(standing.message).toContain("does not make it come sooner");
    // Known for the run this process hosts, and said of no other.
    expect(standing.runs[0].remaining_seconds).toBeWithin(115, 121);
    expect(standing.runs[1]).not.toHaveProperty("remaining_seconds");

    await endRun(child.id, { result: { output: { n: 1 } } });
    const result = JSON.parse((await readChildResultText(ctx.orgId, parent.id, child.id))!);
    expect(result).toEqual({ output: { n: 1 } });
  });

  it("a descendant with no result to give says why, and what to do instead", async () => {
    const parent = await seedLivingRun();
    const tree = { rootRunId: parent.id };
    const child = await seedLivingRun({ originRunId: parent.id, ...tree });
    const grandchild = await seedLivingRun({ originRunId: child.id, ...tree });
    const silent = await seedLivingRun({ originRunId: parent.id, ...tree, status: "failed" });
    const answer = (runId: string) =>
      readChildResultText(ctx.orgId, parent.id, runId).then(
        () => "",
        (err: Error) => err.message,
      );
    expect(await answer(grandchild.id)).toContain("launched by one of your child runs");
    expect(await answer(silent.id)).toContain("ended `failed` and delivered no result");
  });

  describe("a file a child published", () => {
    async function publish(
      runId: string,
      file: { name: string; mime: string; bytes: string | Uint8Array<ArrayBuffer> } = {
        name: "notes.md",
        mime: "text/markdown",
        bytes: "# Findings",
      },
      of: TestContext = ctx,
    ): Promise<string> {
      const { row } = await createFileFromStream(
        { orgId: of.orgId, spaceId: of.defaultSpaceId },
        runId,
        { userId: of.user.id, endUserId: null },
        null,
        { name: file.name, mime: file.mime, body: new Blob([file.bytes]).stream() },
      );
      return row.id;
    }

    async function family(overrides: RunOverrides = {}) {
      const parent = await hostedParent();
      const ended = { rootRunId: parent.id, status: "success" as const, ...overrides };
      const child = await seedLivingRun({ originRunId: parent.id, ...ended });
      const grandchild = await seedLivingRun({ originRunId: child.id, ...ended });
      return { parent, child, grandchild };
    }

    it("is read by the runs above it, and given on to another child", async () => {
      const { parent, child, grandchild } = await family();
      for (const publisher of [child, grandchild]) {
        const fileId = await publish(publisher.id);
        expect(await readChildFile(ctx.orgId, parent.id, fileId)).toEqual({
          text: "# Findings",
          mimeType: "text/markdown",
        });
        const { runId } = await launch(parent.id, {
          ...inline(),
          contextFiles: [fileUri(fileId)],
        });
        const consumed = await db
          .select({ fileId: fileLinks.fileId })
          .from(fileLinks)
          .where(eq(fileLinks.consumerRunId, runId));
        expect(consumed).toEqual([{ fileId }]);
      }
    });

    it("is readable text when it published it as `content` under an extension of no known type", async () => {
      const parent = await hostedParent();
      const child = await seedLivingRun({ originRunId: parent.id, rootRunId: parent.id });
      const { uploader } = runFilePublisher(
        { id: child.id, orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
        new AbortController().signal,
        null,
      );
      for (const [name, text, mimeType] of [
        ["x.py", "print('\u00e9t\u00e9')\n", "text/plain"],
        ["page.unknown", "<!doctype html><script>alert(1)</script>", "text/plain"],
        ["schema.sql", "select 1;", "application/x-sql"],
      ] as const) {
        const { id } = await uploader.content(text, name);
        const [stored] = await db.select({ mime: files.mime }).from(files).where(eq(files.id, id));
        expect(stored).toEqual({ mime: mimeType });
        expect(await readChildFile(ctx.orgId, parent.id, id)).toEqual({ text, mimeType });
      }
    });

    it("is unknown to any other run, as is a file no descendant published", async () => {
      const { parent, child, grandchild } = await family();
      const stranger = await seedLivingRun({ status: "success" });
      const mcpLaunched = await seedLivingRun({ originRunId: parent.id, status: "success" });
      const received = await publish(child.id, { name: "in.txt", mime: "text/plain", bytes: "in" });
      await db.update(files).set({ purpose: "user_upload" }).where(eq(files.id, received));

      const ofChild = await publish(child.id);
      const unknown: Array<[reader: string, fileId: string]> = [
        [parent.id, await publish(stranger.id)],
        [parent.id, await publish(mcpLaunched.id)],
        [parent.id, await publish(parent.id)],
        [parent.id, received],
        [parent.id, "file_00000000000000000000"],
        [grandchild.id, ofChild],
        [stranger.id, ofChild],
      ];
      for (const [reader, fileId] of unknown) {
        expect(await readChildFile(ctx.orgId, reader, fileId)).toBeNull();
      }

      const other = await createTestContext({ orgSlug: "otherorg" });
      const theirs = { orgId: other.orgId, spaceId: other.defaultSpaceId, userId: other.user.id };
      const theirParent = await seedLivingRun(theirs);
      const theirChild = await seedLivingRun({
        ...theirs,
        originRunId: theirParent.id,
        rootRunId: theirParent.id,
      });
      const theirFile = await publish(theirChild.id, undefined, other);
      expect(await readChildFile(other.orgId, theirParent.id, theirFile)).not.toBeNull();
      expect(await readChildFile(ctx.orgId, theirParent.id, theirFile)).toBeNull();
      expect(await readChildFile(ctx.orgId, parent.id, theirFile)).toBeNull();
    });

    it("with no text to read, or too large, says who can open it", async () => {
      const { parent, child } = await family();
      const refusal = (fileId: string) =>
        readChildFile(ctx.orgId, parent.id, fileId).then(
          () => "",
          (err: Error) => err.message,
        );
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const image = await publish(child.id, { name: "chart.png", mime: "image/png", bytes: png });
      expect(await refusal(image)).toStartWith("'chart.png' is not text (image/png)");
      expect(await refusal(image)).toContain("`context_files`");

      const large = await publish(child.id);
      await db
        .update(files)
        .set({ size: MAX_SOURCE_BYTES + 1 })
        .where(eq(files.id, large));
      expect(await refusal(large)).toStartWith("'notes.md' is over 16 MiB");
      expect(await refusal(large)).toContain("`context_files`");
    });
  });

  it("an oversized error is cut where the child's state is read, for its call and its notice alike", async () => {
    const error = "x".repeat(RUN_RESULT_INLINE_MAX_BYTES + 5_000);
    const child = await seedLivingRun({ status: "failed", error });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const told = (await readChildRun(scope, child.id))!.payload.error as string;
    expect(told).toEndWith(`(cut: ${error.length} bytes)`);
    expect(told.length).toBeLessThan(RUN_RESULT_INLINE_MAX_BYTES + 100);
  });
});

describe("an inline child's `api_call` limit", () => {
  const CRM = "@acme/crm";
  const FILES = "https://api.acme.test/files/**";
  let ctx: TestContext;
  let connectionId: string;
  let release: (() => void) | undefined;
  /** At each model request of the child: the limit its loop holds, the methods it is offered. */
  let started: Array<{ access: unknown; methods: unknown }>;
  let parentId: string;

  type ModelTool = {
    name: string;
    parameters: { properties: { method: { enum: string[] } } };
  };

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "runtreeapi" });
    await seedDefaultOrgModel(ctx);
    const manifest = apiIntegrationManifest({
      name: CRM,
      apiCall: { authKey: "primary" },
      auths: {
        primary: {
          type: "oauth2",
          authorizationEndpoint: "https://idp.acme.test/authorize",
          tokenEndpoint: "https://idp.acme.test/token",
          scopeCatalog: ["read", "write"].map((value) => ({ value, label: value })),
          authorizedUris: ["https://api.acme.test/**"],
          delivery: httpHeaderDelivery({ name: "Authorization", field: "access_token" }),
        },
      },
    });
    const { orgId, defaultSpaceId: spaceId } = ctx;
    await seedPackage({
      id: CRM,
      orgId,
      homeSpaceId: spaceId,
      type: "integration",
      source: "local",
      draftManifest: manifest,
    });
    await seedPublishedVersion(CRM, "1.0.0", {
      manifest: manifest as unknown as Record<string, unknown>,
    });
    await activatePackage({ orgId, spaceId }, CRM);
    connectionId = await seedIntegrationConnection(ctx, CRM);

    started = [];
    scriptModel(async (body) => {
      const [child] = await db.select().from(runs).where(eq(runs.originRunId, parentId));
      const declared = (JSON.parse(body) as { tools: ModelTool[] }).tools;
      const schema = declared.find(({ name }) => name.endsWith("api_call"))?.parameters;
      started.push({
        access: hostedRunTreeScope(child!.id).apiAccess.get(CRM),
        methods: schema?.properties.method.enum,
      });
      return noModel();
    });
  });

  afterEach(async () => {
    release?.();
    release = undefined;
    await db.update(runs).set({ status: "success" }).where(eq(runs.id, parentId));
  });
  scriptedRuns();

  /** Launches an inline child of a parent whose `api_call` is limited to `apiAccess`. */
  async function launchUnderReader(
    manifest: Record<string, unknown>,
    apiAccess: ApiAccess = { methods: ["GET"] },
    configuration: Record<string, unknown> = {},
  ) {
    const agentId = `@${ctx.org.slug}/reader`;
    await seedAgent({ id: agentId, orgId: ctx.orgId, createdBy: ctx.user.id });
    const held = {
      integrationVersions: { [CRM]: { version: "1.0.0", source: "version" as const } },
      connections: {
        [CRM]: [{ connectionId, source: "run_override" as const, label: "CRM", accountId: "a" }],
      },
    };
    const parent = await seedRun({
      packageId: agentId,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      status: "running",
      resolvedIntegrationVersions: held.integrationVersions,
      resolvedConnections: held.connections,
    });
    parentId = parent.id;
    const apiCall = { toolName: "api_call", apiAccess };
    const specs = [
      { integrationId: CRM, toolAllowlist: ["api_call"], apiCalls: [apiCall] },
    ] as unknown as IntegrationSpawnSpec[];
    release = holdRunTreeScope(parentId, {
      ...held,
      launchedAt: Date.now(),
      deadlineAt: Date.now() + 600_000,
      payerUserId: null,
      skills: new Set(),
      agentSkills: new Map(),
      tools: specTools(specs),
      apiAccess: specApiAccess(specs),
      configuration,
      seat: { whileWaiting: (work) => work(), heldSince: () => Date.now() },
      // `launchChildRun` reads no child: only the `start_run` tool does.
      children: {} as HostedRunTreeScope["children"],
      launchChild: launchChildRun,
    });
    return launchChildRun(
      { runId: parentId, orgId: ctx.orgId, toolCallId: "call_1" },
      { kind: "inline", manifest, prompt: "Lis le CRM." },
      new AbortController().signal,
    );
  }

  const naming = (limit?: Record<string, unknown>) => ({
    ...inlineAgentManifest([CRM]),
    integrations_configuration: {
      [CRM]: { tools: ["api_call"], ...(limit ? { _meta: { "dev.appstrate/api": limit } } : {}) },
    },
  });

  it.each([
    ["names its dependencies", () => naming(), { methods: ["GET"] }],
    ["inherits them", () => inlineAgentManifest(), { methods: ["GET"] }],
    ["sets `uris` alone", () => naming({ uris: [FILES] }), { methods: ["GET"], uris: [FILES] }],
  ])(
    "is its parent's where its manifest leaves it open: one that %s",
    async (_, manifest, access) => {
      const { runId } = await launchUnderReader(manifest());
      await waitUntil("the child's first model request", async () => started.length > 0);
      expect(started[0]).toEqual({ access, methods: ["GET"] });
      const [child] = await db.select().from(runs).where(eq(runs.id, runId));
      expect(await readRunApiAccess(CRM, child!, runId)).toEqual(access as never);
    },
  );

  it.each<[string, () => Record<string, unknown>, ApiAccess]>([
    ["past its parent's", () => naming({ methods: ["GET", "POST"] }), { methods: ["GET"] }],
    ["when its parent's cannot be read", () => naming(), { methods: [], uris: [] }],
  ])("is refused %s, before any row", async (_, manifest, parentAccess) => {
    await expect(launchUnderReader(manifest(), parentAccess)).rejects.toMatchObject({
      status: 403,
      code: "run_tree_api_access_not_held",
    });
    expect(await db.select().from(runs).where(eq(runs.originRunId, parentId))).toEqual([]);
  });

  describe("on its parent's connection, broader ones refused", () => {
    const asking = (...scopes: string[]) => ({ [CRM]: { tools: ["api_call"], scopes } });
    const launch = (manifest: Record<string, unknown>) =>
      launchUnderReader(manifest, undefined, asking("read", "write"));

    beforeEach(async () => {
      await db
        .update(integrationConnections)
        .set({ scopesGranted: ["read", "write"] })
        .where(eq(integrationConnections.id, connectionId));
      await db
        .update(spacePackages)
        .set({ refuseBroaderConnections: true })
        .where(eq(spacePackages.packageId, CRM));
    });

    it("launches a child inheriting its parent's scopes", async () => {
      const { runId } = await launch(inlineAgentManifest());
      const [child] = await db.select().from(runs).where(eq(runs.id, runId));
      expect(child!.resolvedConnections?.[CRM]?.[0]?.connectionId).toBe(connectionId);
    });

    it("refuses one asking fewer, naming the `scopes` to ask", async () => {
      const manifest = { ...naming(), integrations_configuration: asking("read") };
      await expect(launch(manifest)).rejects.toMatchObject({
        code: "missing_integration_connection",
        message: expect.stringContaining(`\`integrations_configuration["${CRM}"].scopes\``),
      });
    });
  });
});
