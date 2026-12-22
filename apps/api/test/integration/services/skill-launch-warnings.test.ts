// SPDX-License-Identifier: Apache-2.0

/**
 * The launch warnings about the agent's skills, judged on the archive of the skill versions the
 * run bundles. `skill_scripts_need_sandbox`: raised for a skill that ships scripts when no
 * integration the agent declares gives the run a workspace, and only then. `skills_fill_context`:
 * raised when the skills loaded in the system prompt take more than a quarter of the window of the
 * model the run starts on.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { resolveRunPreflight } from "../../../src/services/run-pipeline.ts";
import { getPackage } from "../../../src/services/package-catalog.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { truncateAll } from "../../helpers/db.ts";
import {
  seedOrgModel,
  seedOrgModelProviderKey,
  seedPackage,
  seedPublishedVersion,
} from "../../helpers/seed.ts";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import { uploadPackageFiles } from "../../../src/services/package-items/storage.ts";
import * as storage from "@appstrate/db/storage";
import {
  AGENT_PACKAGES_BUCKET,
  versionZipKey,
} from "../../../src/services/package-storage-keys.ts";
import { localIntegrationManifest } from "../../helpers/integration-manifests.ts";
import { getTestApp } from "../../helpers/app.ts";
import { authHeaders } from "../../helpers/auth.ts";
import { RUNNER_PROTOCOL_HEADERS } from "../../helpers/runner-protocol.ts";
import { warningSteps } from "../../helpers/transcript.ts";
import { waitForRunPipelineSettled } from "../../helpers/run-connection-fixtures.ts";

const AGENT = "@skillwarn/agent";
const SKILL = "@skillwarn/tooling";
const BOX = "@skillwarn/box";

let ctx: TestContext;

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "skillwarn" });
});

async function seedSkill(files: Record<string, string>): Promise<void> {
  await seedPackage({
    id: SKILL,
    type: "skill",
    orgId: ctx.orgId,
    homeSpaceId: ctx.defaultSpaceId,
    createdBy: ctx.user.id,
    draftManifest: { name: SKILL, version: "1.0.0", type: "skill" },
    draftContent: "---\nname: tooling\ndescription: Runs the tooling.\n---\nRun scripts/go.sh.",
  });
  await seedPublishedVersion(SKILL, "1.0.0", { files });
  await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, SKILL);
}

async function seedWorkspaceIntegration(sized: boolean): Promise<void> {
  const manifest = localIntegrationManifest({
    name: BOX,
    server: { workspace: { mount: "/workspace", access: "rw" } },
    auths: {},
  }) as unknown as Record<string, unknown>;
  // An unauthenticated integration omits `auths`.
  delete manifest.auths;
  manifest._meta = {
    ...(manifest._meta as Record<string, unknown>),
    "dev.appstrate/runner": { sized },
  };
  await seedPackage({
    id: BOX,
    type: "integration",
    orgId: ctx.orgId,
    homeSpaceId: ctx.defaultSpaceId,
    createdBy: ctx.user.id,
    draftManifest: manifest,
  });
  await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, BOX);
}

async function launchWarnings(opts: { integration?: boolean; remoteRunner?: true } = {}) {
  await seedPackage({
    id: AGENT,
    orgId: ctx.orgId,
    homeSpaceId: ctx.defaultSpaceId,
    createdBy: ctx.user.id,
    draftManifest: {
      name: AGENT,
      version: "1.0.0",
      type: "agent",
      dependencies: {
        skills: { [SKILL]: "^1.0.0" },
        ...(opts.integration ? { integrations: { [BOX]: "^1.0.0" } } : {}),
      },
    },
    draftContent: "Do the task.",
  });
  await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
  const agent = await getPackage(AGENT, ctx.orgId);
  const warnings = await resolveRunPreflight({
    agent: agent!,
    versionRef: "draft",
    spaceId: ctx.defaultSpaceId,
    orgId: ctx.orgId,
    actor: { type: "user", id: ctx.user.id },
    ...(opts.remoteRunner ? { remoteRunner: true } : {}),
  });
  return warnings.filter((w) => w.code === "skill_scripts_need_sandbox");
}

async function seedDefaultModel(contextWindow?: number): Promise<void> {
  const providerKey = await seedOrgModelProviderKey({
    orgId: ctx.orgId,
    label: "Upstream",
    apiShape: "openai-completions",
    baseUrl: "https://api.openai.test/v1",
    apiKey: "sk-test",
  });
  const preset = await seedOrgModel({
    orgId: ctx.orgId,
    configId: providerKey.configId!,
    modelId: "gpt-test",
    enabled: true,
    ...(contextWindow ? { contextWindow } : {}),
  });
  await setDefaultModel(ctx.orgId, preset.id);
}

/** The runs themselves are not under test: their provider refuses at once, so they end quickly. */
async function withRefusingProvider(launch: () => Promise<Response>): Promise<Response> {
  const outer = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) =>
    String(input instanceof Request ? input.url : input).startsWith("https://api.openai.test/")
      ? Promise.resolve(Response.json({ error: { message: "refused" } }, { status: 400 }))
      : outer(input, init)) as typeof fetch;
  try {
    const res = await launch();
    await waitForRunPipelineSettled();
    return res;
  } finally {
    globalThis.fetch = outer;
  }
}

describe("skill_scripts_need_sandbox", () => {
  it("warns about a skill shipping scripts when nothing gives the run a workspace", async () => {
    await seedSkill({ "scripts/go.sh": "echo go" });
    const warnings = await launchWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.field).toBe(`skills.${SKILL}`);
    expect(warnings[0]!.message).toContain(SKILL);
  });

  it("says nothing for a skill without scripts", async () => {
    await seedSkill({ "reference/notes.md": "notes" });
    expect(await launchWarnings()).toEqual([]);
  });

  it("says nothing when a declared integration gives the run a workspace", async () => {
    await seedSkill({ "scripts/go.sh": "echo go" });
    await seedWorkspaceIntegration(true);
    expect(await launchWarnings({ integration: true })).toEqual([]);
  });

  it("still warns when the integration mounts the workspace but is not sized to the run", async () => {
    await seedSkill({ "scripts/go.sh": "echo go" });
    await seedWorkspaceIntegration(false);
    expect(await launchWarnings({ integration: true })).toHaveLength(1);
  });

  it("reads a published skill version's archive once", async () => {
    await seedSkill({ "scripts/go.sh": "echo go" });
    expect(await launchWarnings()).toHaveLength(1);
    // Its bytes cannot change: the next launch answers without them.
    await storage.deleteFile(AGENT_PACKAGES_BUCKET, versionZipKey(SKILL, "1.0.0"));
    const agent = await getPackage(AGENT, ctx.orgId);
    const again = await resolveRunPreflight({
      agent: agent!,
      versionRef: "draft",
      spaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      actor: { type: "user", id: ctx.user.id },
    });
    expect(again.map((w) => w.code)).toContain("skill_scripts_need_sandbox");
  });

  it("says nothing for a run on a remote runner, which has a workspace of its own", async () => {
    await seedSkill({ "scripts/go.sh": "echo go" });
    expect(await launchWarnings({ remoteRunner: true })).toEqual([]);
  });
});

describe("skill_scripts_need_sandbox at the launch doors", () => {
  const app = getTestApp();
  const manifest = {
    name: AGENT,
    display_name: "Agent",
    description: "Runs the tooling.",
    author: "tester",
    timeout: 300,
    version: "1.0.0",
    type: "agent",
    schema_version: "0.1",
    dependencies: { skills: { [SKILL]: "^1.0.0" }, integrations: {} },
  };

  async function seedPublishedAgent(published = manifest): Promise<void> {
    await seedSkill({ "scripts/go.sh": "echo go" });
    await seedPackage({
      id: AGENT,
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      draftManifest: published,
      draftContent: "Do the task.",
    });
    await seedPublishedVersion(AGENT, "1.0.0", { manifest: published, content: "Do the task." });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
  }

  const codes = async (res: Response) =>
    ((await res.json()) as { warnings: { code: string }[] }).warnings.map((w) => w.code);

  it("names the skill on a run the platform executes", async () => {
    await seedPublishedAgent();
    await seedDefaultModel();
    const res = await withRefusingProvider(async () =>
      app.request(`/api/agents/${AGENT}/run`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ input: {} }),
      }),
    );
    expect(res.status).toBe(201);
    expect(await codes(res)).toContain("skill_scripts_need_sandbox");
  });

  it("says a timeout above the ceiling is capped, on an agent and on an inline run", async () => {
    await seedPublishedAgent({ ...manifest, timeout: 7200 });
    await seedDefaultModel();
    const launch = (path: string, body: unknown) =>
      withRefusingProvider(async () =>
        app.request(path, {
          method: "POST",
          headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    const prompt = "Do the task.";
    for (const res of [
      await launch(`/api/agents/${AGENT}/run`, { input: {} }),
      await launch("/api/runs/inline", { manifest: { ...manifest, timeout: 7200 }, prompt }),
    ]) {
      expect(await codes(res)).toContain("timeout_capped");
    }
    const within = await launch("/api/runs/inline", { manifest, prompt });
    expect(await codes(within)).not.toContain("timeout_capped");
  });

  it("says nothing on a run a remote runner executes with its own tools", async () => {
    await seedPublishedAgent();
    const res = await app.request("/api/runs/remote", {
      method: "POST",
      headers: {
        ...authHeaders(ctx),
        ...RUNNER_PROTOCOL_HEADERS,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        source: { kind: "registry", packageId: AGENT, stage: "published", spec: "1.0.0" },
        spaceId: ctx.defaultSpaceId,
        input: {},
      }),
    });
    expect(res.status).toBe(201);
    expect(await codes(res)).not.toContain("skill_scripts_need_sandbox");
  });

  it("says nothing on an inline run a remote runner executes with its own tools", async () => {
    await seedSkill({ "scripts/go.sh": "echo go" });
    const res = await app.request("/api/runs/remote", {
      method: "POST",
      headers: {
        ...authHeaders(ctx),
        ...RUNNER_PROTOCOL_HEADERS,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        source: { kind: "inline", manifest, prompt: "Do the task." },
        spaceId: ctx.defaultSpaceId,
        input: {},
      }),
    });
    expect(res.status).toBe(201);
    expect(await codes(res)).not.toContain("skill_scripts_need_sandbox");
  });
});

describe("skills_fill_context", () => {
  const app = getTestApp();
  const NOTES = "@skillwarn/notes";
  /** A `SKILL.md` of `tokens` estimated tokens, 3.5 characters each. */
  const skillMd = (tokens: number) => {
    const head = "---\nname: tooling\ndescription: Runs the tooling.\n---\n";
    return head + "x".repeat(Math.floor(tokens * 3.5) - head.length);
  };

  async function seedSkillOf(id: string, tokens: number, draftTokens = tokens): Promise<void> {
    await seedPackage({
      id,
      type: "skill",
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      draftManifest: { name: id, version: "1.0.0", type: "skill" },
      draftContent: skillMd(draftTokens),
    });
    await uploadPackageFiles("skills", ctx.orgId, id, {
      "SKILL.md": new TextEncoder().encode(skillMd(draftTokens)),
    });
    await seedPublishedVersion(id, "1.0.0", { content: skillMd(tokens) });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, id);
  }

  function manifestOf(onDemand: string[] = []): Record<string, unknown> {
    return {
      name: AGENT,
      display_name: "Agent",
      description: "Uses its skills.",
      author: "tester",
      timeout: 300,
      version: "1.0.0",
      type: "agent",
      schema_version: "0.1",
      dependencies: { skills: { [SKILL]: "^1.0.0", [NOTES]: "^1.0.0" }, integrations: {} },
      skills_configuration: Object.fromEntries(onDemand.map((id) => [id, { on_demand: true }])),
    };
  }

  async function seedAgent(manifest: Record<string, unknown>): Promise<void> {
    await seedPackage({
      id: AGENT,
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      draftManifest: manifest,
      draftContent: "Do the task.",
    });
    await seedPublishedVersion(AGENT, "1.0.0", { manifest, content: "Do the task." });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
  }

  type Door = (
    manifest: Record<string, unknown>,
    overrides?: Record<string, string>,
  ) => Promise<Response>;

  const post = async (path: string, body: unknown) =>
    app.request(path, {
      method: "POST",
      headers: {
        ...authHeaders(ctx),
        ...RUNNER_PROTOCOL_HEADERS,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

  const DOORS: Record<"agent" | "inline" | "validate" | "remote" | "remoteInline", Door> = {
    agent: async (manifest, dependency_overrides) => {
      await seedAgent(manifest);
      return withRefusingProvider(() =>
        post(`/api/agents/${AGENT}/run`, { input: {}, dependency_overrides }),
      );
    },
    inline: (manifest) =>
      withRefusingProvider(() => post("/api/runs/inline", { manifest, prompt: "Do the task." })),
    validate: (manifest) => post("/api/runs/inline/validate", { manifest, prompt: "Do the task." }),
    remote: async (manifest, dependency_overrides) => {
      await seedAgent(manifest);
      return post("/api/runs/remote", {
        source: { kind: "registry", packageId: AGENT, stage: "published", spec: "1.0.0" },
        spaceId: ctx.defaultSpaceId,
        input: {},
        dependency_overrides,
      });
    },
    remoteInline: (manifest) =>
      post("/api/runs/remote", {
        source: { kind: "inline", manifest, prompt: "Do the task." },
        spaceId: ctx.defaultSpaceId,
        input: {},
      }),
  };

  /** The warning of one launch, `null` when it has none; the launch itself always succeeds. */
  async function warningAt(
    door: Door,
    manifest: Record<string, unknown> = manifestOf(),
    overrides?: Record<string, string>,
  ): Promise<{ field: string; message: string } | null> {
    const res = await door(manifest, overrides);
    const body = (await res.json()) as {
      warnings: { code: string; field: string; message: string }[];
    };
    expect(res.ok ? "launched" : body).toBe("launched");
    const found = body.warnings.filter((w) => w.code === "skills_fill_context");
    expect(found.length).toBeLessThanOrEqual(1);
    return found[0] ?? null;
  }

  for (const [name, door] of Object.entries(DOORS)) {
    it(`gives both figures and the remedy, on the ${name} door`, async () => {
      await seedDefaultModel(40_000);
      await seedSkillOf(SKILL, 6_000);
      await seedSkillOf(NOTES, 6_000);
      const warning = await warningAt(door);
      expect(warning?.field).toBe("skills");
      expect(warning?.message).toContain("about 12000 tokens");
      expect(warning?.message).toContain("the model configured in Appstrate (40000 tokens)");
      expect(warning?.message).toContain("on_demand");
    });

    it(`counts no on_demand skill, on the ${name} door`, async () => {
      await seedDefaultModel(40_000);
      await seedSkillOf(SKILL, 6_000);
      await seedSkillOf(NOTES, 6_000);
      expect(await warningAt(door, manifestOf([NOTES]))).toBeNull();
    });
  }

  it("says it in the run's transcript, for the launches no one reads the warnings of", async () => {
    await seedDefaultModel(40_000);
    await seedSkillOf(SKILL, 6_000);
    await seedSkillOf(NOTES, 6_000);
    const stepsOf = async (manifest: Record<string, unknown>) => {
      const res = await DOORS.inline(manifest);
      const { id, warnings } = (await res.json()) as {
        id: string;
        warnings: { message: string }[];
      };
      return { warnings, steps: await warningSteps(id, "skills_fill_context") };
    };
    const { warnings, steps } = await stepsOf(manifestOf());
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ level: "warn", message: warnings[0]!.message });
    expect((await stepsOf(manifestOf([NOTES]))).steps).toEqual([]);
  });

  it("says nothing up to a quarter of the window", async () => {
    await seedDefaultModel(40_000);
    await seedSkillOf(SKILL, 5_000);
    await seedSkillOf(NOTES, 5_000);
    expect(await warningAt(DOORS.agent)).toBeNull();
    expect(await warningAt(DOORS.validate)).toBeNull();
  });

  it("measures against the platform's default window when the model declares none", async () => {
    await seedDefaultModel();
    await seedSkillOf(SKILL, 33_000);
    await seedSkillOf(NOTES, 100);
    for (const door of [DOORS.validate, DOORS.agent]) {
      expect((await warningAt(door))?.message).toContain("(128000 tokens)");
    }
  });

  for (const name of ["agent", "remote"] as const) {
    it(`judges the draft a dependency override runs, on the ${name} door`, async () => {
      await seedDefaultModel(40_000);
      await seedSkillOf(SKILL, 100, 11_000);
      await seedSkillOf(NOTES, 100);
      expect(await warningAt(DOORS[name], manifestOf(), { [SKILL]: "draft" })).not.toBeNull();
      expect(await warningAt(DOORS.validate)).toBeNull();
    });
  }

  it("validates an agent whose skill cannot be read", async () => {
    await seedDefaultModel(40_000);
    await seedSkillOf(SKILL, 12_000);
    await seedSkillOf(NOTES, 100);
    await storage.deleteFile(AGENT_PACKAGES_BUCKET, versionZipKey(SKILL, "1.0.0"));
    expect(await warningAt(DOORS.validate)).toBeNull();
  });
});
