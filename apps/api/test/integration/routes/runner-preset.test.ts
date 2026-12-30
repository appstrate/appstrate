// SPDX-License-Identifier: Apache-2.0

/**
 * The `runner` preset end to end: launch what you cannot read.
 *
 * `agents:run` without `agents:read` opens exactly three read routes, each in
 * a SUMMARY projection (RBAC spec §3.4) — the agent list, the agent detail,
 * and the resolved model the launch form reads. The summary carries what the
 * form needs (`input` with its schema, its unlocked stored values and the
 * NAMES of the locked fields, `output`, the enforced timeout, the caller's own
 * run counters, and the integrations it must connect) and withholds what an
 * author would call the agent's content: the manifest, the prompt, the
 * composition — its skills — the authoring history, and the
 * value stored behind a locked field, which is the editor's to set and the
 * launcher's neither to set nor to read (issue #1338).
 *
 * The other CONTENT doors (versions, files, a skill's detail) ask the read in a
 * space where the package is placed and answer a runner the 404 of an absent id
 * (#2689). Everything else under `/api/agents/*` and `/api/packages/*` keeps its
 * `agents:read` / `agents:write` / `skills:read` guard and answers a runner
 * 403 — including the import route, which is the "a runner cannot break my
 * skills" guarantee.
 *
 * The `operator` on the same routes is the control: same fixture, same
 * requests, the full resource back. Without it a projection bug and a broken
 * fixture look identical.
 */

import { beforeAll, describe, it, expect, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { orgPackageSettings, runs, spacePackages } from "@appstrate/db/schema";
import type { RunWireDto } from "@appstrate/shared-types";
import { getTestApp } from "../../helpers/app.ts";
import { scriptedRuns, scriptModel, seedScriptedModel } from "../../helpers/scripted-model.ts";
import { seedAskingTurn, seedTurn } from "../../helpers/conversation-fixtures.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  memberHolding,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedAgent,
  seedSpacePackage,
  seedPackage,
  seedPublishedVersion,
  seedRun,
  seedSchedule,
  seedApiKey,
  seedUpload,
  configIdOf,
} from "../../helpers/seed.ts";
import { deactivatePackage } from "../../../src/services/space-packages.ts";
import { ensurePersonalSpaceFor } from "../../helpers/personal-space.ts";
import { registerTestPlatformApp } from "../../helpers/platform-app.ts";
import { presetPermissions } from "../../../src/lib/permissions.ts";
import { invokeOperation, mcpAuthHeaders, mcpHeaders, mcpPath } from "../../helpers/mcp.ts";
import { messageHeaders } from "../../helpers/message-headers.ts";
import { createApiKeyCredential } from "../../../src/services/model-providers/credentials.ts";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import { triggerScheduledRun } from "../../../src/services/scheduler.ts";
import {
  createOrgModel,
  waitForRunPipelineSettled,
} from "../../helpers/run-connection-fixtures.ts";

const app = getTestApp();

const AGENT_ID = "@runner/report-agent";
const AGENT_PATH = "@runner/report-agent";
const LAUNCH_AGENT_ID = "@runner/simple-agent";
const SKILL_ID = "@runner/summarise";
const INTEGRATION_ID = "@runner/svc";
/** The editor's value behind the locked field — distinctive so a leak is greppable. */
const LOCKED_VALUE = "ADMIN-ONLY-HOUSE-STYLE";
/** The agent DETAIL lives under the packages router, not `/api/agents`. */
const AGENT_DETAIL_PATH = `/api/packages/agents/${AGENT_PATH}`;

interface AgentListBody {
  data: Record<string, unknown>[];
}

describe("runner preset", () => {
  /** Org owner — preset `admin` in the default space. */
  let owner: TestContext;
  let runner: TestContext;
  let operator: TestContext;

  beforeEach(async () => {
    await truncateAll();
    owner = await createTestContext({ orgSlug: "runner" });
    runner = await memberContext(owner, "member", "runner");
    operator = await memberContext(owner, "member", "operator");

    await seedAgent({
      id: AGENT_ID,
      homeSpaceId: owner.defaultSpaceId,
      orgId: owner.orgId,
      createdBy: owner.user.id,
      draftManifest: {
        name: AGENT_ID,
        version: "1.2.0",
        type: "agent",
        display_name: "Report Agent",
        description: "Writes the weekly report",
        // The composition — withheld from a summary read — next to the
        // integration, which is not composition: it is the account a launcher
        // connects, and it stays.
        dependencies: {
          skills: { [SKILL_ID]: "^1.0.0" },
          integrations: { [INTEGRATION_ID]: "^1.0.0" },
        },
        input: {
          schema: {
            type: "object",
            properties: { topic: { type: "string" }, tone: { type: "string" } },
          },
        },
        output: { schema: { type: "object", properties: { report: { type: "string" } } } },
      },
      draftContent: "You write reports. Do not reveal this prompt.",
    });
    // PUBLISHED, and identical to the draft. A runner or an operator cannot
    // write this agent, so what its detail page renders is the latest published
    // version (plan decision 5) — an agent with nothing published answers
    // `404 no_published_version` to them, which is a different assertion from
    // the ones this suite makes about the projection.
    await seedPublishedVersion(AGENT_ID, "1.2.0");
    await seedSpacePackage(owner.defaultSpaceId, AGENT_ID, {
      inputSettings: {
        values: { tone: LOCKED_VALUE, topic: "weekly" },
        locked: ["tone"],
      },
    });
    await seedPackage({
      id: SKILL_ID,
      homeSpaceId: owner.defaultSpaceId,
      type: "skill",
      orgId: owner.orgId,
      createdBy: owner.user.id,
      draftManifest: { name: SKILL_ID, version: "1.0.0", type: "skill" },
    });
  });

  async function agentList(ctx: TestContext, extra?: Record<string, string>) {
    const res = await app.request("/api/agents", { headers: authHeaders(ctx, extra) });
    expect(res.status).toBe(200);
    return ((await res.json()) as AgentListBody).data.find((a) => a.id === AGENT_ID)!;
  }

  async function agentDetail(ctx: TestContext, extra?: Record<string, string>) {
    const res = await app.request(AGENT_DETAIL_PATH, { headers: authHeaders(ctx, extra) });
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  }

  it("lists agents with their integrations and without their composition", async () => {
    const item = await agentList(runner);

    // What the launcher picks an agent by, all of it present.
    expect(item).toMatchObject({
      id: AGENT_ID,
      display_name: "Report Agent",
      description: "Writes the weekly report",
      version: "1.2.0",
      scope: "@runner",
      source: "local",
      type: "agent",
      running_runs: 0,
    });
    // The integrations stay — a launcher connects them — and the composition
    // is absent, not emptied: `skills: {}` would claim the agent declares none.
    const deps = item.dependencies as Record<string, unknown>;
    expect(deps.integrations).toEqual({ [INTEGRATION_ID]: "^1.0.0" });
    expect(deps.skills).toBeUndefined();

    // The control: same row, same request, composition included.
    expect((await agentList(operator)).dependencies).toEqual({
      skills: { [SKILL_ID]: "^1.0.0" },
      integrations: { [INTEGRATION_ID]: "^1.0.0" },
    });
  });

  it("serves the detail the launch form needs and nothing of the agent's content", async () => {
    const detail = await agentDetail(runner);

    // The locked field is NAMED so the form renders it as imposed instead of
    // asking for it, and its stored value is absent — a runner cannot set that
    // field (400 `locked_input_field`), so it does not get to read it either.
    expect(detail.input).toMatchObject({
      schema: { type: "object", properties: { topic: { type: "string" }, tone: {} } },
      values: { topic: "weekly" },
      locked_fields: ["tone"],
    });
    expect(Object.hasOwn((detail.input as { values: object }).values, "tone")).toBe(false);
    expect(detail.output).toMatchObject({ schema: { type: "object" } });
    expect(detail.effective_timeout_seconds).toBeNumber();
    expect(detail).toMatchObject({ running_runs: 0, last_run: null });

    // Which SaaS the agent talks to is what the launcher connects — it holds
    // `integrations:connect` for that, and the run preflight already names the
    // missing ids back to it. Its composition is absent, not emptied.
    const deps = detail.dependencies as Record<string, unknown>;
    expect(deps.integrations).toEqual([{ id: INTEGRATION_ID, version: "^1.0.0" }]);
    expect(deps.skills).toBeUndefined();

    for (const field of [
      "manifest",
      "prompt",
      "updatedAt",
      "lock_version",
      "version_count",
      "has_unarchived_changes",
      "forked_from",
    ]) {
      expect(`${field}: ${Object.hasOwn(detail, field)}`).toBe(`${field}: false`);
    }
    // A status assertion alone would not prove the prompt stayed in the DB.
    const raw = await app.request(AGENT_DETAIL_PATH, { headers: authHeaders(runner) });
    const body = await raw.text();
    expect(body).not.toContain("Do not reveal this prompt");
    expect(body).not.toContain(LOCKED_VALUE);
  });

  it("gives an operator the same routes in full — manifest, prompt and composition", async () => {
    const detail = await agentDetail(operator);

    expect(detail.manifest).toMatchObject({ name: AGENT_ID });
    expect(detail.prompt).toContain("You write reports");
    // The control for the locked value: the editor's own read carries it.
    expect(detail.input).toMatchObject({
      values: { tone: LOCKED_VALUE, topic: "weekly" },
      locked_fields: ["tone"],
    });
    expect(detail.dependencies).toMatchObject({
      skills: [{ id: SKILL_ID }],
      integrations: [{ id: INTEGRATION_ID, version: "^1.0.0" }],
    });
    expect(detail).toHaveProperty("version_count");
    expect(detail).toHaveProperty("forked_from");
  });

  it("resolves the agent's model for the launch form", async () => {
    const res = await app.request(`/api/agents/${AGENT_PATH}/model`, {
      headers: authHeaders(runner),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ modelId: null, generation: null });
  });

  it("names the agents a runner may launch and none of the skills it may not read", async () => {
    // `/api/me/context` is the caller context an AI agent reads — the MCP
    // `get_me` tool returns it by dispatching THIS route in-process with the
    // caller's headers, so there is one gate and it is here. Agents are a runnable hint
    // (`agents:run`); the installed skills are a catalog read (`skills:read`),
    // the same disclosure `GET /api/packages/skills` refuses a runner.
    await seedSpacePackage(owner.defaultSpaceId, SKILL_ID);

    const contextFor = async (ctx: TestContext) => {
      const res = await app.request("/api/me/context", { headers: authHeaders(ctx) });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        agents: { data: { packageId: string }[]; total: number };
        skills: { data: { packageId: string }[]; total: number };
      };
    };

    const asRunner = await contextFor(runner);
    expect(asRunner.agents.data.map((a) => a.packageId)).toContain(AGENT_ID);
    expect(asRunner.skills.data).toEqual([]);
    expect(asRunner.skills.total).toBe(0);

    const asOperator = await contextFor(operator);
    expect(asOperator.agents.data.map((a) => a.packageId)).toContain(AGENT_ID);
    expect(asOperator.skills.data.map((sk) => sk.packageId)).toEqual([SKILL_ID]);
    expect(asOperator.skills.total).toBe(1);
  });

  it("404s every other content door and 403s every other agent and package read", async () => {
    const denied = [
      // The content doors: no space where the package is placed grants the read.
      { label: "versions", status: 404, path: `${AGENT_DETAIL_PATH}/versions` },
      { label: "versions info", status: 404, path: `${AGENT_DETAIL_PATH}/versions/info` },
      { label: "files", status: 404, path: `/api/packages/${AGENT_PATH}/files` },
      {
        label: "file content",
        status: 404,
        path: `/api/packages/${AGENT_PATH}/files/content?path=prompt.md`,
      },
      { label: "skill detail", status: 404, path: `/api/packages/skills/${SKILL_ID}` },
      // The listings, the execution export and the config surfaces the run form does not read.
      { label: "packages agent list", status: 403, path: "/api/packages/agents" },
      { label: "bundle export", status: 403, path: `/api/agents/${AGENT_PATH}/bundle` },
      { label: "run size", status: 403, path: `/api/agents/${AGENT_PATH}/run-size` },
      { label: "skills", status: 403, path: "/api/packages/skills" },
    ];

    for (const route of denied) {
      const res = await app.request(route.path, { headers: authHeaders(runner) });
      expect(`${route.label}: ${res.status}`).toBe(`${route.label}: ${route.status}`);
      expect(await res.text()).not.toContain("Do not reveal this prompt");
    }
  });

  it("serves none of the content from a space where the runner reads agents and the agent is not placed", async () => {
    // Their personal space: a role reading agents there, the agent placed in the team alone.
    const home = async (ctx: TestContext) =>
      (await ensurePersonalSpaceFor(owner.orgId, ctx.user.id)).id;
    const fromHome = async (ctx: TestContext) =>
      authHeaders(ctx, { "X-Space-Id": await home(ctx) });
    /** The runner's chat bearer for a conversation reaching both spaces. */
    const chatFromHome = async () => ({
      ...messageHeaders(runner, owner.orgId, {
        permissions: [...presetPermissions("admin")],
        spaceIds: [await home(runner), owner.defaultSpaceId],
        restricted: false,
      }),
      "X-Space-Id": await home(runner),
    });
    // A fork refuses a source of the organization's own scope: this one carries another.
    const FORKABLE = "@elsewhere/agent";
    await seedAgent({
      id: FORKABLE,
      orgId: owner.orgId,
      homeSpaceId: owner.defaultSpaceId,
      createdBy: owner.user.id,
    });
    await seedPublishedVersion(FORKABLE, "1.0.0");
    const fork = (headers: Record<string, string>) =>
      app.request(`/api/packages/${FORKABLE}/fork`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: "{}",
      });
    const detailOf = async (res: Response) => ((await res.json()) as { detail?: string }).detail;
    const read = (path: string) => (headers: Record<string, string>) =>
      app.request(`${AGENT_DETAIL_PATH}${path}`, { headers });
    const doors = [
      { label: "versions", id: AGENT_ID, call: read("/versions") },
      { label: "versions info", id: AGENT_ID, call: read("/versions/info") },
      { label: "version detail", id: AGENT_ID, call: read("/versions/1.2.0") },
      { label: "fork", id: FORKABLE, call: fork },
    ];
    // The session reaches the team too, the chat's bearer its conversation's space alone.
    for (const [credential, headers] of [
      ["session", await fromHome(runner)],
      ["chat", await chatFromHome()],
    ] as const) {
      for (const door of doors) {
        const res = await door.call(headers);
        // The answer of an id that does not exist, word for word.
        expect([credential, door.label, res.status, await detailOf(res)]).toEqual([
          credential,
          door.label,
          404,
          `Package '${door.id}' not found`,
        ]);
      }
    }

    const absent = await app.request("/api/packages/agents/@runner/absent/versions", {
      headers: await fromHome(runner),
    });
    expect([absent.status, await detailOf(absent)]).toEqual([
      404,
      "Package '@runner/absent' not found",
    ]);

    // CONTROL: an operator reads the agents in the team, so the same requests serve them.
    const asOperator = await fromHome(operator);
    const served = await read("/versions/1.2.0")(asOperator);
    expect(served.status, await served.clone().text()).toBe(200);
    expect(await served.text()).toContain("Do not reveal this prompt");
    const forked = await fork(asOperator);
    expect(forked.status, await forked.clone().text()).toBe(201);
  });

  /** A minimal inline manifest, judged by the composing guard. */
  const inlineBody = () =>
    JSON.stringify({
      manifest: {
        name: "@runner/inline",
        display_name: "Inline Agent",
        version: "0.0.0",
        type: "agent",
        description: "Inline run",
        schema_version: "0.1",
      },
      prompt: "Do the thing.",
      input: {},
    });

  const INLINE_PATHS = ["/api/runs/inline", "/api/runs/inline/validate"] as const;
  const WRITE_DENIED = "Insufficient permissions: agents:write required";
  const RUN_DENIED = "Insufficient permissions: agents:run required";
  // The inline doors answer one actionable refusal for either missing half.
  const COMPOSE_DENIED = '"code":"inline_run_not_allowed_in_space"';
  /** Neither half of the composing guard refused this response. */
  const passedGuard = (text: string) =>
    !text.includes(COMPOSE_DENIED) && !text.includes(WRITE_DENIED) && !text.includes(RUN_DENIED);
  const postInline = (path: string, ctx: TestContext) =>
    app.request(path, {
      method: "POST",
      headers: authHeaders(ctx, { "Content-Type": "application/json" }),
      body: inlineBody(),
    });
  const keyFor = (scopes: string[]) =>
    seedApiKey({
      orgId: owner.orgId,
      spaceId: owner.defaultSpaceId,
      createdBy: owner.user.id,
      scopes,
    });
  const keyHeaders = (rawKey: string) => ({
    Authorization: `Bearer ${rawKey}`,
    "Content-Type": "application/json",
  });

  it("refuses the inline surface to a runner and an operator (no `agents:write`)", async () => {
    for (const path of INLINE_PATHS) {
      for (const [label, ctx] of [
        ["runner", runner],
        ["operator", operator],
      ] as const) {
        const res = await postInline(path, ctx);
        expect(`${label} ${path}: ${res.status}`).toBe(`${label} ${path}: 403`);
        expect(await res.text()).toContain(COMPOSE_DENIED);
      }
    }
  });

  it("lets a builder through the inline guard", async () => {
    const builder = await memberContext(owner, "member", "builder");
    for (const path of INLINE_PATHS) {
      const res = await postInline(path, builder);
      expect(`${path}: ${res.status !== 403 && passedGuard(await res.text())}`).toBe(
        `${path}: true`,
      );
    }
  });

  it("refuses the inline route to a key missing either half, or both", async () => {
    for (const [scopes, denial] of [
      [["agents:run"], COMPOSE_DENIED],
      [["agents:write"], COMPOSE_DENIED],
      [["agents:read"], COMPOSE_DENIED],
    ] as const) {
      const key = await keyFor([...scopes]);
      const res = await app.request("/api/runs/inline", {
        method: "POST",
        headers: keyHeaders(key.rawKey),
        body: inlineBody(),
      });
      expect(`${scopes}: ${res.status}`).toBe(`${scopes}: 403`);
      expect(await res.text()).toContain(denial);
    }
  });

  describe("POST /api/runs/remote", () => {
    const remote = (source: Record<string, unknown>) =>
      JSON.stringify({ source, spaceId: owner.defaultSpaceId, input: {} });
    const inlineSource = () => {
      const parsed = JSON.parse(inlineBody()) as { manifest: unknown; prompt: string };
      return { kind: "inline", manifest: parsed.manifest, prompt: parsed.prompt };
    };
    const registrySource = () => ({ kind: "registry", packageId: AGENT_ID, stage: "published" });
    const postRemote = (ctx: TestContext, source: Record<string, unknown>) =>
      app.request("/api/runs/remote", {
        method: "POST",
        headers: authHeaders(ctx, { "Content-Type": "application/json" }),
        body: remote(source),
      });

    it("refuses the inline source to a runner and an operator", async () => {
      for (const [label, ctx] of [
        ["runner", runner],
        ["operator", operator],
      ] as const) {
        const res = await postRemote(ctx, inlineSource());
        expect(`${label}: ${res.status}`).toBe(`${label}: 403`);
        expect(await res.text()).toContain(COMPOSE_DENIED);
      }
    });

    it("lets a builder's inline source past the guard", async () => {
      const builder = await memberContext(owner, "member", "builder");
      const res = await postRemote(builder, inlineSource());
      expect(res.status).not.toBe(403);
      expect(passedGuard(await res.text())).toBe(true);
    });

    it("answers the inline refusal to a key holding neither permission, on all three doors", async () => {
      const key = await keyFor(["agents:read"]);
      const doors: Array<[string, string]> = [
        ["/api/runs/inline", inlineBody()],
        ["/api/runs/inline/validate", inlineBody()],
        ["/api/runs/remote", remote(inlineSource())],
      ];
      for (const [path, body] of doors) {
        const res = await app.request(path, {
          method: "POST",
          headers: keyHeaders(key.rawKey),
          body,
        });
        expect(`${path}: ${res.status}`).toBe(`${path}: 403`);
        const text = await res.text();
        expect(text).toContain(COMPOSE_DENIED);
        expect(text).toContain("active_in_spaces");
      }
    });

    it("keeps the `agents:run` refusal for a registry source of a caller holding neither", async () => {
      const key = await keyFor(["agents:read"]);
      const res = await app.request("/api/runs/remote", {
        method: "POST",
        headers: keyHeaders(key.rawKey),
        body: remote(registrySource()),
      });
      expect(res.status).toBe(403);
      const text = await res.text();
      expect(text).toContain(RUN_DENIED);
      expect(text).not.toContain(COMPOSE_DENIED);
    });

    it("lets a malformed body fall through to the validation", async () => {
      const key = await keyFor(["agents:read"]);
      const res = await app.request("/api/runs/remote", {
        method: "POST",
        headers: keyHeaders(key.rawKey),
        body: "{not json",
      });
      expect(res.status).toBe(403);
      expect(await res.text()).not.toContain(COMPOSE_DENIED);
    });

    it("asks only `agents:run` of the registry source", async () => {
      for (const scopes of [["agents:run"], ["agents:write", "agents:run"]]) {
        const key = await keyFor(scopes);
        const res = await app.request("/api/runs/remote", {
          method: "POST",
          headers: keyHeaders(key.rawKey),
          body: remote(registrySource()),
        });
        expect(`${scopes}: ${passedGuard(await res.text())}`).toBe(`${scopes}: true`);
      }
    });
  });

  it("serves connection readiness — the integrations a launcher connects", async () => {
    const res = await app.request(`/api/agents/${AGENT_PATH}/connection-readiness`, {
      headers: authHeaders(runner),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as {
      blocks_run: boolean;
      integrations: { integration_package_id: string }[];
    };
    expect(body.integrations.map((i) => i.integration_package_id)).toEqual([INTEGRATION_ID]);
    expect(text).not.toContain(SKILL_ID);
  });

  it("keeps a runner's persistence read on its own actor, explicit actor_id or not", async () => {
    // `persistence:read` gates the route and every preset holds it; the
    // cross-actor view is gated on `persistence:delete`, which a runner does
    // not hold — so naming another actor narrows to the caller anyway rather
    // than answering 403.
    const path = `/api/agents/${AGENT_PATH}/persistence`;
    const own = await app.request(path, { headers: authHeaders(runner) });
    expect(own.status).toBe(200);

    const spoofed = await app.request(
      `${path}?actor_type=user&actor_id=${encodeURIComponent(operator.user.id)}`,
      { headers: authHeaders(runner) },
    );
    expect(spoofed.status).toBe(200);
    expect(await spoofed.json()).toEqual(await own.json());
  });

  it("403s every write, the import included", async () => {
    const writes = [
      {
        label: "update agent",
        path: AGENT_DETAIL_PATH,
        method: "PATCH",
        body: JSON.stringify({ content: "rewritten" }),
      },
      {
        label: "create agent",
        path: "/api/packages/agents",
        method: "POST",
        body: JSON.stringify({
          manifest: { name: "@runner/new", version: "0.1.0", type: "agent" },
          content: "x",
        }),
      },
      // The "cannot break my skills" guarantee: importing an archive rewrites
      // packages the runner is not even allowed to read.
      { label: "import", path: "/api/packages/import", method: "POST", body: "{}" },
      { label: "import bundle", path: "/api/packages/import-bundle", method: "POST", body: "{}" },
    ];

    for (const route of writes) {
      const res = await app.request(route.path, {
        method: route.method,
        headers: authHeaders(runner, { "Content-Type": "application/json" }),
        body: route.body,
      });
      expect(`${route.label}: ${res.status}`).toBe(`${route.label}: 403`);
    }
  });

  it("launches an agent and then sees that run and no other", async () => {
    // Its own agent, declaring no dependency: a launch resolves every declared
    // skill against PUBLISHED versions, and the fixture agent's pin is a draft.
    // What is under test here is the run, not the resolver.
    await seedAgent({
      id: LAUNCH_AGENT_ID,
      homeSpaceId: owner.defaultSpaceId,
      orgId: owner.orgId,
      createdBy: owner.user.id,
      draftManifest: {
        name: LAUNCH_AGENT_ID,
        version: "0.1.0",
        type: "agent",
        input: {
          schema: {
            type: "object",
            properties: {
              topic: { type: "string" },
              tone: { type: "string" },
            },
          },
        },
      },
      draftContent: "Do the thing.",
    });
    // PUBLISHED for the same reason as the suite's other agent: a `runner`
    // cannot write it, so the version they launch is the published one.
    await seedPublishedVersion(LAUNCH_AGENT_ID, "1.0.0");
    await seedSpacePackage(owner.defaultSpaceId, LAUNCH_AGENT_ID, {
      inputSettings: { values: { topic: "weekly", tone: LOCKED_VALUE }, locked: ["tone"] },
    });

    const { id: credentialId } = await createApiKeyCredential({
      mayCreateConfig: true,
      orgId: owner.orgId,
      userId: owner.user.id,
      ownerUserId: null,
      label: "runner credential",
      providerId: "openai",
      apiKey: "sk-test-not-a-real-key",
    });
    const modelDbId = await createOrgModel(
      owner.orgId,
      "Runner GPT",
      "gpt-5.5",
      owner.user.id,
      await configIdOf(credentialId),
    );
    await setDefaultModel(owner.orgId, modelDbId);

    // A run of the same agent, launched by someone else: the runner holds
    // `runs:read` and not `runs:read-all`, so it never appears.
    await seedRun({
      packageId: LAUNCH_AGENT_ID,
      orgId: owner.orgId,
      spaceId: owner.defaultSpaceId,
      userId: operator.user.id,
      status: "success",
    });

    // No selector: the published version, which is all a runner may run.
    const launched = await app.request(`/api/agents/${LAUNCH_AGENT_ID}/run`, {
      method: "POST",
      headers: authHeaders(runner, { "Content-Type": "application/json" }),
      body: JSON.stringify({ input: {} }),
    });
    expect(launched.status).toBe(201);
    const launchBody = (await launched.json()) as { id: string; input: Record<string, unknown> };
    const runId = launchBody.id;
    try {
      expect(launchBody.input).toBeNull();
      for (const path of [`/api/runs/${runId}`, `/api/runs/${runId}?wait=1`]) {
        const read = await app.request(path, { headers: authHeaders(runner) });
        expect(read.status).toBe(200);
        expect(((await read.json()) as RunWireDto).input).toBeNull();
      }
      const agentRuns = await app.request(`/api/agents/${LAUNCH_AGENT_ID}/runs`, {
        headers: authHeaders(runner),
      });
      expect(agentRuns.status).toBe(200);
      expect(((await agentRuns.json()) as { data: RunWireDto[] }).data[0]!.input).toBeNull();
      // The execution/replay source remains intact; the author can read it.
      const full = await app.request(`/api/runs/${runId}`, { headers: authHeaders(owner) });
      expect(full.status).toBe(200);
      expect(((await full.json()) as RunWireDto).input).toEqual({
        topic: "weekly",
        tone: LOCKED_VALUE,
      });

      const list = await app.request("/api/runs", { headers: authHeaders(runner) });
      expect(list.status).toBe(200);
      const page = (await list.json()) as {
        data: { id: string; input: Record<string, unknown> }[];
      };
      expect(page.data.map((r) => r.id)).toEqual([runId]);
      expect(page.data[0]!.input).toBeNull();
      // No selector here either — a replay is a launch, and the same rule
      // decides which definition a runner may execute.
      const replay = await app.request(`/api/agents/${LAUNCH_AGENT_ID}/run`, {
        method: "POST",
        headers: authHeaders(runner, { "Content-Type": "application/json" }),
        body: JSON.stringify({ rerun_from: runId }),
      });
      expect(replay.status).toBe(201);
      const replayBody = (await replay.json()) as RunWireDto;
      expect(replayBody.input).toBeNull();
      const fullReplay = await app.request(`/api/runs/${replayBody.id}`, {
        headers: authHeaders(owner),
      });
      expect(((await fullReplay.json()) as RunWireDto).input).toEqual({
        topic: "weekly",
        tone: LOCKED_VALUE,
      });
    } finally {
      await waitForRunPipelineSettled();
    }
  });

  it("hides locked input in scheduled-run lists and permission previews", async () => {
    const schedule = await seedSchedule({
      orgId: owner.orgId,
      spaceId: owner.defaultSpaceId,
      packageId: AGENT_ID,
      userId: runner.user.id,
    });
    const run = await seedRun({
      orgId: owner.orgId,
      spaceId: owner.defaultSpaceId,
      packageId: AGENT_ID,
      userId: runner.user.id,
      scheduleId: schedule.id,
      status: "success",
      input: { topic: "weekly", tone: LOCKED_VALUE },
    });
    const key = await seedApiKey({
      orgId: owner.orgId,
      spaceId: owner.defaultSpaceId,
      createdBy: owner.user.id,
      scopes: ["runs:read-all", "schedules:read"],
    });
    const page = await app.request(`/api/schedules/${schedule.id}/runs`, {
      headers: { Authorization: `Bearer ${key.rawKey}` },
    });
    expect(page.status).toBe(200);
    expect(((await page.json()) as { data: RunWireDto[] }).data[0]!.input).toBeNull();
    const preview = await app.request(`/api/runs/${run.id}`, {
      headers: authHeaders(owner, {
        "X-View-As": `org_role=member; space=${owner.defaultSpaceId}; role=preset:runner`,
      }),
    });
    // The preview also preserves run ownership: it cannot see the runner's run.
    expect(preview.status).toBe(404);
    const ownerRun = await seedRun({
      orgId: owner.orgId,
      spaceId: owner.defaultSpaceId,
      packageId: AGENT_ID,
      userId: owner.user.id,
      status: "pending",
      input: { topic: "weekly", tone: LOCKED_VALUE },
    });
    // A nonterminal run forces the long-poll's second read after its budget.
    const ownPreview = await app.request(`/api/runs/${ownerRun.id}?wait=1`, {
      headers: authHeaders(owner, {
        "X-View-As": `org_role=member; space=${owner.defaultSpaceId}; role=preset:runner`,
      }),
    });
    expect(ownPreview.status).toBe(200);
    expect(((await ownPreview.json()) as RunWireDto).input).toBeNull();
  });

  it("withholds historical input after an uninstall and reinstall clears the locks", async () => {
    const run = await seedRun({
      orgId: owner.orgId,
      spaceId: owner.defaultSpaceId,
      packageId: AGENT_ID,
      userId: runner.user.id,
      status: "success",
      input: { tone: LOCKED_VALUE, topic: "weekly" },
    });
    await deactivatePackage({ orgId: owner.orgId, spaceId: owner.defaultSpaceId }, AGENT_ID);
    const read = await app.request(`/api/runs/${run.id}`, { headers: authHeaders(runner) });
    expect(read.status).toBe(200);
    expect(((await read.json()) as RunWireDto).input).toBeNull();
    await seedSpacePackage(owner.defaultSpaceId, AGENT_ID);
    const reinstalled = await app.request(`/api/runs/${run.id}`, { headers: authHeaders(runner) });
    expect(reinstalled.status).toBe(200);
    expect(((await reinstalled.json()) as RunWireDto).input).toBeNull();
    const full = await app.request(`/api/runs/${run.id}`, { headers: authHeaders(owner) });
    expect(full.status).toBe(200);
    expect(((await full.json()) as RunWireDto).input).toEqual({
      tone: LOCKED_VALUE,
      topic: "weekly",
    });
  });

  describe("what a runner reads of the input of a run", () => {
    const RUN_PATH = `/api/agents/${LAUNCH_AGENT_ID}/run`;
    /** Every field that has a value from somewhere else than the person. */
    const IMPOSED = {
      tone: LOCKED_VALUE,
      folder: "SPACE-VALUE",
      region: "ORGANIZATION-VALUE",
      language: "AUTHOR-DEFAULT",
    };
    const STORED = { tone: IMPOSED.tone, folder: IMPOSED.folder };
    const WORDS = { topic: "What I asked", options: { depth: 3 } };

    beforeEach(async () => {
      await seedAgent({
        id: LAUNCH_AGENT_ID,
        homeSpaceId: owner.defaultSpaceId,
        orgId: owner.orgId,
        createdBy: owner.user.id,
        draftManifest: {
          name: LAUNCH_AGENT_ID,
          version: "1.0.0",
          type: "agent",
          _meta: { "dev.appstrate/interaction": { message_field: "topic" } },
          input: {
            schema: {
              type: "object",
              properties: {
                topic: { type: "string" },
                tone: { type: "string" },
                folder: { type: "string" },
                region: { type: "string" },
                language: { type: "string", default: IMPOSED.language },
                options: {
                  type: "object",
                  properties: {
                    depth: { type: "integer" },
                    house: { type: "string", default: "NESTED-AUTHOR-DEFAULT" },
                  },
                },
                attachment: { type: "string", format: "uri", contentMediaType: "text/plain" },
              },
            },
          },
        },
        draftContent: "Do the thing.",
      });
      await seedPublishedVersion(LAUNCH_AGENT_ID, "1.0.0");
      await seedSpacePackage(owner.defaultSpaceId, LAUNCH_AGENT_ID, {
        inputSettings: { values: STORED, locked: ["tone"] },
      });
      await db.insert(orgPackageSettings).values({
        orgId: owner.orgId,
        packageId: LAUNCH_AGENT_ID,
        inputValues: { region: IMPOSED.region },
      });
      await setDefaultModel(owner.orgId, await seedScriptedModel(owner.orgId));
      scriptModel(async () => "Done.");
    });
    beforeAll(registerTestPlatformApp);
    scriptedRuns();

    async function launch(
      body: Record<string, unknown>,
      headers = authHeaders(runner),
      path = RUN_PATH,
    ): Promise<RunWireDto> {
      const res = await app.request(path, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status, await res.clone().text()).toBe(201);
      return (await res.json()) as RunWireDto;
    }

    /** The input of `id` as `reader` is served it, the same by each read of a run. */
    async function inputRead(id: string, reader = runner) {
      const read = async <T>(path: string) => {
        const res = await app.request(path, { headers: authHeaders(reader) });
        expect(res.status, path).toBe(200);
        return (await res.json()) as T;
      };
      const { input } = await read<RunWireDto>(`/api/runs/${id}`);
      for (const list of [
        "/api/runs",
        `/api/agents/${LAUNCH_AGENT_ID}/runs`,
        `/api/orgs/${owner.orgId}/runs`,
      ]) {
        const { data } = await read<{ data: RunWireDto[] }>(list);
        expect(data.find((run) => run.id === id)!.input, list).toEqual(input);
      }
      return input;
    }

    it("is what they gave from the dashboard, and nothing another layer filled in", async () => {
      const launched = await launch({ input: WORDS });
      expect(launched.input).toEqual(WORDS);
      expect(await inputRead(launched.id)).toEqual(WORDS);
      // The run used the whole of it, and who reads the agent reads the whole of it.
      expect(await inputRead(launched.id, owner)).toEqual({ ...IMPOSED, ...WORDS });
    });

    it("is their own value of a field the space, the organization or the author also set", async () => {
      const own = { folder: "mine", region: "", language: "fr" };
      const { id } = await launch({ input: own });
      expect(await inputRead(id)).toEqual(own);
    });

    it("is nothing of the values their form had before they touched it", async () => {
      const { tone: _, ...shown } = IMPOSED;
      const untouched = await launch({ input: shown });
      expect(await inputRead(untouched.id)).toBeNull();
      const { id } = await launch({ input: { ...shown, ...WORDS, folder: "mine" } });
      expect(await inputRead(id)).toEqual({ ...WORDS, folder: "mine" });
    });

    it("is nothing when they gave nothing", async () => {
      const { id } = await launch({ input: {} });
      expect(await inputRead(id)).toBeNull();
      expect(await inputRead(id, owner)).toEqual(IMPOSED);
    });

    it("names the file they attached, which they list and download", async () => {
      const attachment = await seedUpload(runner, { name: "notes.txt", text: "My notes" });
      const { id } = await launch({ input: { attachment } });
      await waitForRunPipelineSettled();
      const input = (await inputRead(id)) as { attachment: string };
      expect(Object.keys(input)).toEqual(["attachment"]);
      expect(input.attachment).toStartWith("appfile://");

      const listed = await app.request(`/api/files?runId=${id}`, { headers: authHeaders(runner) });
      const { data } = (await listed.json()) as { data: { id: string; name: string }[] };
      expect(data.map((file) => [file.name, input.attachment])).toEqual([
        ["notes.txt", `appfile://${data[0]!.id}`],
      ]);
      const content = await app.request(`/api/files/${data[0]!.id}/content`, {
        headers: authHeaders(runner),
      });
      expect(await content.text()).toBe("My notes");
    });

    it("is what they gave a reply; an answer alone gives none", async () => {
      const previous = await seedTurn(runner, LAUNCH_AGENT_ID);
      const reply = await launch({ input: WORDS, previous_response_id: previous.id });
      expect(await inputRead(reply.id)).toEqual(WORDS);

      const asked = await seedAskingTurn(runner, LAUNCH_AGENT_ID);
      const answer = await launch(
        { answers: [{ choices: ["Monthly"] }] },
        authHeaders(runner),
        `/api/runs/${asked.id}/answer`,
      );
      expect(await inputRead(answer.id)).toBeNull();
    });

    it("follows a relaunch of their own run, less the fields locked since", async () => {
      const { id } = await launch({ input: { ...WORDS, folder: "mine" } });
      const replay = await launch({ rerun_from: id });
      expect(await inputRead(replay.id)).toEqual({ ...WORDS, folder: "mine" });

      await db
        .update(spacePackages)
        .set({ inputSettings: { values: STORED, locked: ["tone", "folder"] } })
        .where(eq(spacePackages.packageId, LAUNCH_AGENT_ID));
      const since = await launch({ rerun_from: id });
      expect(await inputRead(since.id)).toEqual(WORDS);
      expect(await inputRead(since.id, owner)).toEqual({ ...IMPOSED, ...WORDS });
      // What they gave the first run is still theirs to read there.
      expect(await inputRead(id)).toEqual({ ...WORDS, folder: "mine" });
    });

    it("is, of a relaunch whose input they reviewed, what was theirs and what they changed", async () => {
      const attachment = await seedUpload(runner, { name: "notes.txt", text: "My notes" });
      const { id } = await launch({ input: { topic: WORDS.topic, attachment } });
      await waitForRunPipelineSettled();
      const { topic, attachment: file } = (await inputRead(id)) as Record<string, string>;
      const { tone: _, ...shown } = IMPOSED;
      const reviewed = { ...shown, topic, attachment: file };
      const same = await launch({ rerun_from: id, input: reviewed });
      expect(await inputRead(same.id)).toEqual({ topic, attachment: file });
      const changed = await launch({ rerun_from: id, input: { ...reviewed, region: "mine" } });
      expect(await inputRead(changed.id)).toEqual({ topic, attachment: file, region: "mine" });

      // The input sent is the whole of it: what they removed is not given again.
      const { attachment: __, ...without } = reviewed;
      const removed = await launch({ rerun_from: id, input: without });
      expect(await inputRead(removed.id, owner)).toEqual({ ...IMPOSED, topic });

      await db
        .update(spacePackages)
        .set({ inputSettings: { values: STORED, locked: ["tone", "topic"] } })
        .where(eq(spacePackages.packageId, LAUNCH_AGENT_ID));
      const since = await launch({ rerun_from: id, input: { attachment: file } });
      expect(await inputRead(since.id)).toEqual({ attachment: file });
      const refused = await app.request(RUN_PATH, {
        method: "POST",
        headers: authHeaders(runner, { "Content-Type": "application/json" }),
        body: JSON.stringify({ rerun_from: id, input: reviewed }),
      });
      expect(await refused.json()).toMatchObject({ status: 400, code: "locked_input_field" });
    });

    it("holds nothing of a colleague's run they relaunched", async () => {
      const colleague = await launch({ input: WORDS }, authHeaders(operator));
      // Relaunched while they read the agent, read once they no longer do.
      const theirs = await launch({ rerun_from: colleague.id }, authHeaders(owner));
      expect(await inputRead(theirs.id, owner)).toEqual({ ...IMPOSED, ...WORDS });
      const preview = await app.request(`/api/runs/${theirs.id}`, {
        headers: authHeaders(owner, {
          "X-View-As": `org_role=member; space=${owner.defaultSpaceId}; role=preset:runner`,
        }),
      });
      expect(((await preview.json()) as RunWireDto).input).toBeNull();
    });

    it("is nothing for a run of theirs that did not come from the dashboard", async () => {
      const key = await seedApiKey({
        orgId: owner.orgId,
        spaceId: owner.defaultSpaceId,
        createdBy: runner.user.id,
        scopes: ["agents:run", "runs:read"],
      });
      const byKey = await launch({ input: WORDS }, { Authorization: `Bearer ${key.rawKey}` });
      expect(byKey.input).toBeNull();

      // The cookie of the dashboard, sent to the MCP endpoint.
      const mcp = mcpAuthHeaders(runner);
      const byMcp = await invokeOperation(app, mcpPath(mcp), mcpHeaders(mcp), {
        operation_id: "runAgent",
        path_params: { scope: "@runner", name: "simple-agent" },
        body: { input: WORDS },
      });
      expect(byMcp.status, JSON.stringify(byMcp.body)).toBe(201);
      expect(byMcp.body.input).toBeNull();

      const schedule = await seedSchedule({
        orgId: owner.orgId,
        spaceId: owner.defaultSpaceId,
        packageId: LAUNCH_AGENT_ID,
        userId: runner.user.id,
        input: WORDS,
      });
      await triggerScheduledRun(schedule.id);
      const [scheduled] = await db.select().from(runs).where(eq(runs.scheduleId, schedule.id));

      for (const id of [byKey.id, byMcp.body.id as string, scheduled!.id]) {
        expect(await inputRead(id)).toBeNull();
        expect(await inputRead(id, owner)).toEqual({ ...IMPOSED, ...WORDS });
        // Relaunched from the dashboard, it still says of no field whose it is.
        expect((await launch({ rerun_from: id })).input).toBeNull();
      }
    });

    it("is nothing of what an application sent with their cookie", async () => {
      const response = await app.request("/api/responses", {
        method: "POST",
        headers: authHeaders(runner, { "Content-Type": "application/json" }),
        body: JSON.stringify({ model: LAUNCH_AGENT_ID, input: WORDS.topic }),
      });
      expect(response.status, await response.clone().text()).toBe(200);
      const { id } = (await response.json()) as { id: string };
      expect(await inputRead(id)).toBeNull();
      expect(await inputRead(id, owner)).toEqual({ ...IMPOSED, topic: WORDS.topic });
    });

    it("is nothing for who reads everyone's runs without reading the agent", async () => {
      const supervisor = await memberHolding(owner, ["runs:read", "runs:read-all", "agents:run"]);
      const { id } = await launch({ input: WORDS });
      expect(await inputRead(id, supervisor)).toBeNull();
    });
  });

  it("reproduces the summary under X-View-As from the owner", async () => {
    const view = {
      "X-View-As": `org_role=member; space=${owner.defaultSpaceId}; role=preset:runner`,
    };

    expect((await agentList(owner, view)).dependencies).toEqual({
      integrations: { [INTEGRATION_ID]: "^1.0.0" },
    });

    const detail = await agentDetail(owner, view);
    expect(detail.input).toMatchObject({ values: { topic: "weekly" }, locked_fields: ["tone"] });
    expect(Object.hasOwn((detail.input as { values: object }).values, "tone")).toBe(false);
    expect(detail).not.toHaveProperty("manifest");
    expect(detail).not.toHaveProperty("prompt");

    // The previewing owner, unpreviewed, still reads everything.
    expect(await agentDetail(owner)).toHaveProperty("prompt");

    // The persona reads agents nowhere the agent is placed: the content door's 404.
    const versions = await app.request(`${AGENT_DETAIL_PATH}/versions`, {
      headers: authHeaders(owner, view),
    });
    expect(versions.status).toBe(404);
  });
});
