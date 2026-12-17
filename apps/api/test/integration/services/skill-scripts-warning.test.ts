// SPDX-License-Identifier: Apache-2.0

/**
 * The launch warning `skill_scripts_need_sandbox`: raised for a skill that ships scripts when no
 * integration the agent declares gives the run a workspace, and only then. Judged on the archive
 * of the skill version the run bundles.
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
import * as storage from "@appstrate/db/storage";
import {
  AGENT_PACKAGES_BUCKET,
  versionZipKey,
} from "../../../src/services/package-storage-keys.ts";
import { localIntegrationManifest } from "../../helpers/integration-manifests.ts";
import { getTestApp } from "../../helpers/app.ts";
import { authHeaders } from "../../helpers/auth.ts";
import { RUNNER_PROTOCOL_HEADERS } from "../../helpers/runner-protocol.ts";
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

  async function seedPublishedAgent(): Promise<void> {
    await seedSkill({ "scripts/go.sh": "echo go" });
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

  const codes = async (res: Response) =>
    ((await res.json()) as { warnings: { code: string }[] }).warnings.map((w) => w.code);

  it("names the skill on a run the platform executes", async () => {
    await seedPublishedAgent();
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
    });
    await setDefaultModel(ctx.orgId, preset.id);
    // The run itself is not under test: its provider refuses at once, so it ends quickly.
    const outer = globalThis.fetch;
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) =>
      String(input instanceof Request ? input.url : input).startsWith("https://api.openai.test/")
        ? Promise.resolve(Response.json({ error: { message: "refused" } }, { status: 400 }))
        : outer(input, init)) as typeof fetch;
    try {
      const res = await app.request(`/api/agents/${AGENT}/run`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ input: {} }),
      });
      expect(res.status).toBe(201);
      expect(await codes(res)).toContain("skill_scripts_need_sandbox");
      await waitForRunPipelineSettled();
    } finally {
      globalThis.fetch = outer;
    }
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
