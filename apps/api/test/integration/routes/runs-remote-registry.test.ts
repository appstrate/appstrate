// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests for `POST /api/runs/remote` — `kind: "registry"` path.
 *
 * The registry path is the deterministic-attribution variant: the runner
 * declares the package by id and the server reads the manifest from its
 * own catalog. No fingerprint reconciliation, no shadow row, no spoof
 * surface. This suite exercises the happy paths (published + draft) and
 * the four 4xx branches the resolver enforces.
 *
 * Out of scope: pipeline dispatch (Docker / sink event ingestion). Same
 * as the inline-run suite — covered by classic-run integration tests.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { getTestApp } from "../../helpers/app.ts";
import { RUNNER_PROTOCOL_HEADERS } from "../../helpers/runner-protocol.ts";
import {
  buildCloudEventEnvelope,
  RUNNER_PROTOCOL_HEADER,
  RUNNER_PROTOCOL_VERSION,
  signFresh,
  transcriptEntryEvent,
  transcriptStep,
} from "@appstrate/afps-runtime/events";
import { countTestSelects, truncateAll, db } from "../../helpers/db.ts";
import {
  addOrgMember,
  authHeaders,
  createTestContext,
  createTestUser,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  loseVersionArchive,
  seedPackage,
  seedPackageVersion,
  seedPublishedVersion,
  seedSpace,
  seedSpaceMember,
  seedSpacePackage,
} from "../../helpers/seed.ts";
import { resolveRegistryAgent } from "../../../src/services/registry-run-resolver.ts";
import { activatePackage, updateSpacePackage } from "../../../src/services/space-packages.ts";
import { buildMinimalZip, uploadPackageZip } from "../../../src/services/package-storage.ts";
import {
  runs,
  packages,
  packageVersions,
  integrationConnections,
  integrationPins,
} from "@appstrate/db/schema";
import {
  inlineAgentManifest,
  seedConnectionTestIntegration,
  seedIntegrationConnection,
} from "../../helpers/run-connection-fixtures.ts";
import { computeIntegrity } from "@appstrate/core/integrity";
import { validateManifest } from "@appstrate/core/validation";
import { expectProblem } from "../../helpers/assertions.ts";
import { localIntegrationManifest } from "../../helpers/integration-manifests.ts";
import { expectRejectedField } from "../../helpers/body-validation.ts";
import { _resetCacheForTesting as resetEnvCache } from "@appstrate/env";
import { PLATFORM_WRITER } from "../../../src/services/assistant/lock.ts";

const app = getTestApp();

const PROMPT = "You are a helpful agent.";

function publishedManifest(version = "1.2.3") {
  return {
    name: "@acme/briefing",
    display_name: "Briefing Agent",
    version,
    type: "agent",
    description: "Test agent",
    schema_version: "0.1",
    author: "tester",
    timeout: 300,
    dependencies: { skills: {}, integrations: {} },
  } as const;
}

/**
 * Publish `manifest` as `@acme/briefing@version` and install it in the default
 * space: draft row, version row, `latest` dist-tag (a thin `seedPackageVersion`
 * INSERT does not write one, but the unspecified-spec resolution path needs it)
 * and the artefact bytes the resolver reads the prompt from.
 */
async function seedRegistryAgent(
  ctx: TestContext,
  manifest: Record<string, unknown>,
  version: string,
) {
  await seedPackage({
    orgId: ctx.orgId,
    id: "@acme/briefing",
    homeSpaceId: ctx.defaultSpaceId,
    type: "agent",
    draftManifest: manifest,
    draftContent: PROMPT,
  });
  await seedPublishedVersion("@acme/briefing", version, { manifest, content: PROMPT });
  await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, "@acme/briefing");
}

async function seedPublishedAgent(ctx: TestContext, version = "1.2.3") {
  await seedRegistryAgent(
    ctx,
    publishedManifest(version) as unknown as Record<string, unknown>,
    version,
  );
}

/**
 * Manifest with a single file input field (`format: "uri"` + `contentMediaType`).
 * Used to exercise the remote file-input gate: platform-stored URIs
 * (`upload://` / `appfile://`) are rejected because a remote run executes on
 * the caller's host, whose workspace the platform never provisions.
 */
function fileInputManifest(version = "3.0.0") {
  return {
    ...publishedManifest(version),
    input: {
      schema: {
        type: "object",
        properties: {
          file: { type: "string", format: "uri", contentMediaType: "application/pdf" },
        },
      },
    },
  } as const;
}

async function seedFileInputAgent(ctx: TestContext, version = "3.0.0") {
  await seedRegistryAgent(
    ctx,
    fileInputManifest(version) as unknown as Record<string, unknown>,
    version,
  );
}

describe("POST /api/runs/remote — kind: registry", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "acme" });
  });

  async function post(body: unknown) {
    return app.request("/api/runs/remote", {
      method: "POST",
      headers: {
        ...authHeaders(ctx),
        "Content-Type": "application/json",
        ...RUNNER_PROTOCOL_HEADERS,
      },
      body: JSON.stringify(body),
    });
  }

  /** `integrations_unbound` as `GET /api/runs/{id}` serves it. */
  async function unboundOnRun(runId: string): Promise<unknown> {
    const res = await app.request(`/api/runs/${runId}`, { headers: authHeaders(ctx) });
    expect(res.status).toBe(200);
    return ((await res.json()) as { integrations_unbound: unknown }).integrations_unbound;
  }

  it("creates a run attributed to the published version (no shadow row)", async () => {
    await seedPublishedAgent(ctx, "1.2.3");

    const res = await post({
      source: {
        kind: "registry",
        packageId: "@acme/briefing",
        stage: "published",
        spec: "1.2.3",
      },
      spaceId: ctx.defaultSpaceId,
      input: {},
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string };
    expect(body.id).toBeString();

    // Run is attributed to the real package, not a shadow row.
    const [run] = await db.select().from(runs).where(eq(runs.id, body.id)).limit(1);
    expect(run).toBeDefined();
    expect(run!.packageId).toBe("@acme/briefing");
    expect(run!.versionLabel).toBe("1.2.3");
    expect(run!.versionRef).toBe("1.2.3");

    // No ephemeral shadow package was created.
    const ephemerals = await db
      .select({ id: packages.id })
      .from(packages)
      .where(eq(packages.ephemeral, true));
    expect(ephemerals).toHaveLength(0);
  });

  it.skipIf(process.env.TEST_TIER !== "0")(
    "resolves each published selector with one catalogue lookup",
    async () => {
      await seedPublishedAgent(ctx);
      for (const spec of ["1.2.3", "^1.0.0", undefined]) {
        const selects = await countTestSelects(async () => {
          const selected = await resolveRegistryAgent({
            orgId: ctx.orgId,
            spaceId: ctx.defaultSpaceId,
            packageId: "@acme/briefing",
            stage: "published",
            spec,
          });
          expect(selected.agent.prompt).toBe(PROMPT);
        }, /^select .* from "package_(?:versions|dist_tags)"/i);
        expect(selects).toBeLessThanOrEqual(3);
      }
    },
  );

  it("resolves `latest` when no spec is supplied", async () => {
    await seedPublishedAgent(ctx, "1.0.0");

    const res = await post({
      source: { kind: "registry", packageId: "@acme/briefing", stage: "published" },
      spaceId: ctx.defaultSpaceId,
      input: {},
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string };
    const [run] = await db.select().from(runs).where(eq(runs.id, body.id)).limit(1);
    expect(run!.versionLabel).toBe("1.0.0");
    expect(run!.versionRef).toBe("1.0.0");
  });

  it("still runs a published version whose manifest carries a retired AFPS 1.x dependency key", async () => {
    // The `dependencies.tools` / `dependencies.providers` keys AFPS 2.0
    // retired (#1021). Author input rejects them; a PUBLISHED manifest carrying one
    // must keep validating, because it is re-validated on every run and the
    // artifact is immutable + integrity-checked — closing `dependencies` would
    // make such an agent permanently unrunnable with no repair path.
    const version = "2.2.0";
    const manifest = {
      ...publishedManifest(version),
      dependencies: { tools: { "@appstrate/report": "^1.0.0" } },
    } as unknown as Record<string, unknown>;

    // Non-vacuity guard: the WRITE direction must still refuse this exact
    // manifest, otherwise the 201 below proves nothing.
    expect(validateManifest(manifest).valid).toBe(false);

    await seedPackage({
      orgId: ctx.orgId,
      id: "@acme/briefing",
      homeSpaceId: ctx.defaultSpaceId,
      type: "agent",
      draftManifest: manifest,
      draftContent: PROMPT,
    });
    await seedPublishedVersion("@acme/briefing", version, { manifest, content: PROMPT });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, "@acme/briefing");

    const res = await post({
      source: { kind: "registry", packageId: "@acme/briefing", stage: "published", spec: version },
      spaceId: ctx.defaultSpaceId,
      input: {},
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string };
    const [run] = await db.select().from(runs).where(eq(runs.id, body.id)).limit(1);
    expect(run!.packageId).toBe("@acme/briefing");
    expect(run!.versionRef).toBe(version);
  });

  it("rejects a published version whose stored manifest is malformed with 500", async () => {
    // The counterpart of the test above, and what makes it mean something: a
    // stored manifest the validator refuses DOES fail the run. So the 201
    // there is not the route being lenient — it is the retired-id drop, and
    // the day the read path stops dropping, that test lands on this 500.
    const version = "2.1.0";
    const { display_name: _omitted, ...withoutDisplayName } = publishedManifest(version);
    const manifest = withoutDisplayName as unknown as Record<string, unknown>;

    await seedPackage({
      orgId: ctx.orgId,
      id: "@acme/briefing",
      homeSpaceId: ctx.defaultSpaceId,
      type: "agent",
      // The draft column keeps a valid manifest: only the published snapshot
      // is malformed, so the failure can only come from the published path.
      draftManifest: publishedManifest(version) as unknown as Record<string, unknown>,
      draftContent: PROMPT,
    });
    await seedPublishedVersion("@acme/briefing", version, { manifest, content: PROMPT });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, "@acme/briefing");

    const res = await post({
      source: { kind: "registry", packageId: "@acme/briefing", stage: "published", spec: version },
      spaceId: ctx.defaultSpaceId,
      input: {},
    });

    expect(res.status).toBe(500);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("invalid_stored_manifest");
  });

  it("creates a draft run with versionLabel `draft`", async () => {
    await seedPackage({
      orgId: ctx.orgId,
      id: "@acme/draft-only",
      homeSpaceId: ctx.defaultSpaceId,
      type: "agent",
      draftManifest: {
        name: "@acme/draft-only",
        display_name: "Draft-only Agent",
        version: "0.0.1",
        type: "agent",
        schema_version: "0.1",
        author: "tester",
        dependencies: { skills: {}, integrations: {} },
      } as unknown as Record<string, unknown>,
      draftContent: "draft prompt",
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, "@acme/draft-only");

    const res = await post({
      source: { kind: "registry", packageId: "@acme/draft-only", stage: "draft" },
      spaceId: ctx.defaultSpaceId,
      input: {},
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string };
    const [run] = await db.select().from(runs).where(eq(runs.id, body.id)).limit(1);
    expect(run!.packageId).toBe("@acme/draft-only");
    expect(run!.versionLabel).toBe("draft");
    expect(run!.versionRef).toBe("draft");
  });

  it("refuses `stage: draft` to a caller who cannot WRITE the agent", async () => {
    // `stage: "draft"` is `?version=draft` spelled for this surface, so it
    // answers to the same authority. Without this, the 403 the platform run
    // route returns is a formality any holder of `agents:run` steps around by
    // posting here instead — measured 201 against 403 on the same agent.
    await seedPackage({
      orgId: ctx.orgId,
      id: "@acme/draft-only",
      homeSpaceId: ctx.defaultSpaceId,
      type: "agent",
      draftManifest: {
        name: "@acme/draft-only",
        display_name: "Draft-only Agent",
        version: "0.0.1",
        type: "agent",
        schema_version: "0.1",
        author: "tester",
        dependencies: { skills: {}, integrations: {} },
      } as unknown as Record<string, unknown>,
      draftContent: "draft prompt",
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, "@acme/draft-only");
    // Publish one too, so the control below runs the SAME agent from the SAME
    // caller and the only thing that changes is the stage.
    await seedPublishedVersion("@acme/draft-only", "0.0.1", {
      manifest: { ...publishedManifest("0.0.1"), name: "@acme/draft-only" },
      content: PROMPT,
    });

    const operator = await createTestUser();
    await addOrgMember(ctx.orgId, operator.id, "member");
    await seedSpaceMember({
      spaceId: ctx.defaultSpaceId,
      userId: operator.id,
      presetRole: "operator",
    });
    const asOperator = {
      Cookie: operator.cookie,
      "X-Org-Id": ctx.orgId,
      "X-Space-Id": ctx.defaultSpaceId,
      "Content-Type": "application/json",
      ...RUNNER_PROTOCOL_HEADERS,
    };

    const refused = await app.request("/api/runs/remote", {
      method: "POST",
      headers: asOperator,
      body: JSON.stringify({
        source: { kind: "registry", packageId: "@acme/draft-only", stage: "draft" },
        spaceId: ctx.defaultSpaceId,
        input: {},
      }),
    });
    expect(refused.status, await refused.clone().text()).toBe(403);
    expect((await refused.json()) as { code?: string }).toMatchObject({
      code: "draft_not_writable",
    });
    expect(await db.select().from(runs).where(eq(runs.packageId, "@acme/draft-only"))).toHaveLength(
      0,
    );

    // The discriminating control: the SAME caller, the SAME agent, published.
    // The refusal above is about the stage, not about `agents:run`.
    const allowed = await app.request("/api/runs/remote", {
      method: "POST",
      headers: asOperator,
      body: JSON.stringify({
        source: { kind: "registry", packageId: "@acme/draft-only", stage: "published" },
        spaceId: ctx.defaultSpaceId,
        input: {},
      }),
    });
    expect(allowed.status, await allowed.clone().text()).toBe(201);
  });

  it("rejects a malformed draft manifest with 400", async () => {
    // Seed a draft that's missing required AFPS fields (no `display_name`,
    // no `schema_version`). The full-AFPS validator must catch this here
    // instead of letting the run pipeline crash later with a less
    // actionable error.
    await seedPackage({
      orgId: ctx.orgId,
      id: "@acme/broken-draft",
      homeSpaceId: ctx.defaultSpaceId,
      type: "agent",
      draftManifest: {
        name: "@acme/broken-draft",
        version: "0.0.1",
        type: "agent",
        // display_name + schema_version intentionally omitted
        dependencies: { skills: {}, integrations: {} },
      } as unknown as Record<string, unknown>,
      draftContent: "draft prompt",
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, "@acme/broken-draft");

    const res = await post({
      source: { kind: "registry", packageId: "@acme/broken-draft", stage: "draft" },
      spaceId: ctx.defaultSpaceId,
      input: {},
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("invalid_draft_manifest");
  });

  it("rejects a missing package with 404", async () => {
    const res = await post({
      source: { kind: "registry", packageId: "@acme/does-not-exist", stage: "published" },
      spaceId: ctx.defaultSpaceId,
      input: {},
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("package_not_found");
  });

  it("rejects an uninstalled package with 404", async () => {
    // Seed an org-owned package + version but DON'T install it in the space.
    await seedPackage({
      orgId: ctx.orgId,
      id: "@acme/briefing",
      homeSpaceId: ctx.defaultSpaceId,
      type: "agent",
      draftManifest: publishedManifest() as unknown as Record<string, unknown>,
      draftContent: PROMPT,
    });
    await seedPackageVersion({
      packageId: "@acme/briefing",
      version: "1.2.3",
      integrity: "sha256-test",
      artifactSize: 1024,
      manifest: publishedManifest() as unknown as Record<string, unknown>,
    });

    const res = await post({
      source: { kind: "registry", packageId: "@acme/briefing", stage: "published" },
      spaceId: ctx.defaultSpaceId,
      input: {},
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { code?: string; detail: string };
    expect(body.code).toBe("package_not_active_in_space");
    expect(body.detail).toEndWith(
      `Activate it with POST /api/spaces/${ctx.defaultSpaceId}/packages {"packageId":"@acme/briefing"}.`,
    );
  });

  it("rejects an unresolvable spec with 404", async () => {
    await seedPublishedAgent(ctx, "1.0.0");
    const res = await post({
      source: {
        kind: "registry",
        packageId: "@acme/briefing",
        stage: "published",
        spec: "9.9.9",
      },
      spaceId: ctx.defaultSpaceId,
      input: {},
    });
    expect(res.status).toBe(404);
  });

  // #1533: a published version whose archive cannot be read has no prompt. The
  // resolver must refuse it as `422 version_artifact_unavailable` — the platform
  // run route's answer — instead of handing `""` to readiness, which blamed the
  // author (`400 empty_prompt`) or, with an unconnected integration, the caller
  // (`409`), hiding the storage fault either way.
  describe("unreadable published artifact", () => {
    const INTEG = "@acme/svc";

    function launch() {
      return post({
        source: {
          kind: "registry",
          packageId: "@acme/briefing",
          stage: "published",
          spec: "1.2.3",
        },
        spaceId: ctx.defaultSpaceId,
        input: {},
      });
    }

    it("refuses a version whose ZIP is gone with 422, never running the draft", async () => {
      await seedPublishedAgent(ctx, "1.2.3");
      await loseVersionArchive("@acme/briefing", "1.2.3");
      // The seeded draft is runnable (non-empty prompt): the 422 and zero run
      // rows prove it was not substituted for the missing version.
      await expectProblem(await launch(), 422, { code: "version_artifact_unavailable" });
      expect(await db.select().from(runs).where(eq(runs.packageId, "@acme/briefing"))).toHaveLength(
        0,
      );
    });

    it("refuses an archive whose bytes differ from the resolved catalogue row", async () => {
      await seedPublishedAgent(ctx);
      await uploadPackageZip(
        "@acme/briefing",
        "1.2.3",
        buildMinimalZip(publishedManifest(), "A different prompt"),
      );
      await expectProblem(await launch(), 500, { code: "bundle_integrity_mismatch" });
      expect(await db.select().from(runs).where(eq(runs.packageId, "@acme/briefing"))).toHaveLength(
        0,
      );
    });

    it("keeps the signature gate's coded 422 when a required policy parses a corrupt archive", async () => {
      await seedPublishedAgent(ctx, "1.2.3");
      const corrupt = new TextEncoder().encode("not a zip");
      await uploadPackageZip("@acme/briefing", "1.2.3", corrupt);
      await db
        .update(packageVersions)
        .set({ integrity: computeIntegrity(corrupt) })
        .where(eq(packageVersions.packageId, "@acme/briefing"));
      // A run is an EXECUTION read, so `required` parses the bytes before the
      // unzip: the failure is a bundle-layer throw, coded — never an uncoded 500.
      const saved = process.env.AFPS_SIGNATURE_POLICY;
      process.env.AFPS_SIGNATURE_POLICY = "required";
      resetEnvCache();
      try {
        await expectProblem(await launch(), 422, { code: "bundle_invalid" });
      } finally {
        if (saved === undefined) delete process.env.AFPS_SIGNATURE_POLICY;
        else process.env.AFPS_SIGNATURE_POLICY = saved;
        resetEnvCache();
      }
      expect(await db.select().from(runs).where(eq(runs.packageId, "@acme/briefing"))).toHaveLength(
        0,
      );
    });

    it("reports the unreadable artifact ahead of a missing integration connection", async () => {
      await seedPackage({
        id: INTEG,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        type: "integration",
        source: "local",
        draftManifest: localIntegrationManifest({
          name: INTEG,
          auths: { primary: { type: "api_key" } },
          tools_policy: { search: {} },
        }),
      });
      await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, INTEG);
      await seedRegistryAgent(
        ctx,
        {
          ...publishedManifest("1.2.3"),
          dependencies: { skills: {}, integrations: { [INTEG]: "^1.0.0" } },
          integrations_configuration: { [INTEG]: { tools: ["search"], required: true } },
        } as unknown as Record<string, unknown>,
        "1.2.3",
      );

      // Control: with the archive intact, the same launch is the 409 — so the
      // 422 below is precedence, not an integration the fixture failed to declare.
      await expectProblem(await launch(), 409, { code: "missing_integration_connection" });

      await loseVersionArchive("@acme/briefing", "1.2.3");
      await expectProblem(await launch(), 422, { code: "version_artifact_unavailable" });
      expect(await db.select().from(runs).where(eq(runs.packageId, "@acme/briefing"))).toHaveLength(
        0,
      );
    });
  });

  it("names in its 409 the caller's other spaces where the agent and its required integration are active", async () => {
    const INTEG = "@acme/svc";
    await seedPackage({
      id: INTEG,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: localIntegrationManifest({
        name: INTEG,
        auths: { primary: { type: "api_key" } },
        tools_policy: { search: {} },
      }),
    });
    await seedPublishedVersion(INTEG, "1.0.0");
    // The agent pins the published integration; its author's unfinished draft cannot change
    // this refusal into an invalid-manifest error or remove the suggested active space.
    await db.update(packages).set({ draftManifest: {} }).where(eq(packages.id, INTEG));
    // Switched off here, on in `Elsewhere` with the agent.
    await seedSpacePackage(ctx.defaultSpaceId, INTEG, { enabled: false });
    await seedRegistryAgent(
      ctx,
      {
        ...publishedManifest("1.2.3"),
        dependencies: { skills: {}, integrations: { [INTEG]: "^1.0.0" } },
        integrations_configuration: { [INTEG]: { tools: ["search"], required: true } },
      } as unknown as Record<string, unknown>,
      "1.2.3",
    );
    const elsewhere = await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" });
    await seedSpacePackage(elsewhere.id, "@acme/briefing");
    await seedSpacePackage(elsewhere.id, INTEG);

    const problem = await expectProblem(
      await post({
        source: { kind: "registry", packageId: "@acme/briefing", stage: "published" },
        spaceId: ctx.defaultSpaceId,
        input: {},
      }),
      409,
      { code: "missing_integration_connection" },
    );
    expect(problem.errors).toEqual([
      expect.objectContaining({ field: `integrations.${INTEG}`, code: "integration_not_active" }),
    ]);
    expect(problem.active_in_spaces).toEqual([{ id: elsewhere.id, name: "Elsewhere" }]);
  });

  // The afps-runtime `api_call` tool takes no connection argument, so a remote
  // runner cannot address a set: its credential-proxy calls would 409 forever.
  describe("a connection set", () => {
    const INTEG = "@acme/svc";
    let a: string;
    let b: string;

    beforeEach(async () => {
      // Published 1.0.0: the remote kickoff freezes the agent's `^1.0.0` pin
      // against published versions before it snapshots the connections.
      await seedConnectionTestIntegration(ctx, INTEG);
      await seedRegistryAgent(
        ctx,
        {
          ...publishedManifest("1.2.3"),
          dependencies: { skills: {}, integrations: { [INTEG]: "^1.0.0" } },
          integrations_configuration: { [INTEG]: { tools: ["search"] } },
        } as unknown as Record<string, unknown>,
        "1.2.3",
      );
      a = await seedIntegrationConnection(ctx, INTEG);
      b = await seedIntegrationConnection(ctx, INTEG);
    });

    async function pinMine(connectionIds: string[]) {
      await db.insert(integrationPins).values({
        spaceId: ctx.defaultSpaceId,
        packageId: "@acme/briefing",
        integrationId: INTEG,
        userId: ctx.user.id,
        connectionIds,
      });
    }

    const launch = () => launchWith("registry");

    it("refuses a run whose cascade binds several connections to one integration (409, remote_binds_one_connection item)", async () => {
      await pinMine([a, b]);
      const problem = await expectProblem(await launch(), 409, {
        code: "missing_integration_connection",
      });
      expect(problem.errors).toEqual([
        {
          field: `integrations.${INTEG}`,
          code: "remote_binds_one_connection",
          title: "Remote Run Binds One Connection",
          message: expect.stringContaining(`'${INTEG}'`),
        },
      ]);
      expect(problem.detail).toContain(INTEG);
      expect(await db.select().from(runs).where(eq(runs.packageId, "@acme/briefing"))).toHaveLength(
        0,
      );
    });

    it("creates the run once the set is narrowed to one (control)", async () => {
      await pinMine([b]);
      const res = await launch();
      expect(res.status).toBe(201);
      expect(((await res.json()) as { warnings: unknown[] }).warnings).toEqual([]);
    });

    it("creates the run with an empty set when a pin names none", async () => {
      await pinMine([]);
      const res = await launch();
      expect(res.status).toBe(201);
      const { id } = (await res.json()) as { id: string };
      const [run] = await db.select().from(runs).where(eq(runs.id, id));
      expect(run!.resolvedConnections).toEqual({ [INTEG]: [] });
      expect(await unboundOnRun(id)).toEqual([
        { integration_package_id: INTEG, code: "integration_unbound", source: "member_pin" },
      ]);
    });

    // Each source shape threads `connection_overrides` through its own key gate and
    // readiness. Two own connections and no pin: only a named set can bind.
    const sources = {
      registry: () => ({
        kind: "registry",
        packageId: "@acme/briefing",
        stage: "published",
        spec: "1.2.3",
      }),
      inline: () => ({ kind: "inline", manifest: inlineAgentManifest([INTEG]), prompt: PROMPT }),
    };

    type Source = keyof typeof sources;

    function launchWith(kind: Source, connectionOverrides?: Record<string, string[]>) {
      return post({
        source: sources[kind](),
        spaceId: ctx.defaultSpaceId,
        input: {},
        ...(connectionOverrides ? { connection_overrides: connectionOverrides } : {}),
      });
    }

    /** The items of a `409 missing_integration_connection`. */
    async function refusalItems(res: Response) {
      const problem = await expectProblem(res, 409, { code: "missing_integration_connection" });
      return problem.errors as {
        field: string;
        code: string;
        message: string;
        candidate_connections?: { id: string }[];
      }[];
    }

    for (const kind of Object.keys(sources) as Source[]) {
      describe(`connection_overrides on a ${kind} source`, () => {
        it("answers must_choose_connection when no set is named, candidates least privilege first, the oldest ahead on a tie", async () => {
          await db
            .update(integrationConnections)
            .set({ createdAt: new Date(Date.now() + 60_000) })
            .where(eq(integrationConnections.id, a));

          const items = await refusalItems(await launchWith(kind));
          expect(items.map((e) => [e.field, e.code])).toEqual([
            [`integrations.${INTEG}`, "must_choose_connection"],
          ]);
          expect(items[0]!.candidate_connections!.map((c) => c.id)).toEqual([b, a]);
          expect(await db.select().from(runs)).toHaveLength(0);
        });

        it("creates the run on the connection it names, kept on the row as run_override", async () => {
          const res = await launchWith(kind, { [INTEG]: [b] });
          expect(res.status, await res.clone().text()).toBe(201);
          const { id } = (await res.json()) as { id: string };

          const [run] = await db.select().from(runs).where(eq(runs.id, id));
          expect(run!.connectionOverrides).toEqual({ [INTEG]: [b] });
          expect(run!.resolvedConnections![INTEG]).toHaveLength(1);
          expect(run!.resolvedConnections![INTEG]![0]).toMatchObject({
            connectionId: b,
            source: "run_override",
          });
        });

        it("refuses a key the manifest does not declare (400), as the agent-run route does", async () => {
          const res = await launchWith(kind, { [INTEG]: [a], "@acme/typo": [b] });
          expect(res.status).toBe(400);
          const body = (await res.json()) as { code: string; errors: unknown[] };
          expect(body.code).toBe("validation_failed");
          expect(body.errors).toEqual([
            expect.objectContaining({
              field: "connection_overrides.@acme/typo",
              code: "undeclared_connection_override",
            }),
          ]);
          expect(await db.select().from(runs)).toHaveLength(0);
        });
      });
    }

    it("refuses an inline run whose set binds several connections and purges its shadow package", async () => {
      const items = await refusalItems(await launchWith("inline", { [INTEG]: [a, b] }));
      expect(items.map((e) => [e.field, e.code])).toEqual([
        [`integrations.${INTEG}`, "remote_binds_one_connection"],
      ]);
      expect(items[0]!.message).toContain("connection_overrides");
      expect(await db.select().from(runs)).toHaveLength(0);
      expect(
        await db.select({ id: packages.id }).from(packages).where(eq(packages.ephemeral, true)),
      ).toHaveLength(0);
    });

    it("refuses a connection the actor cannot reach (409, override_connection_unavailable item)", async () => {
      const colleague = await memberContext(ctx, "member");
      const theirs = await seedIntegrationConnection(colleague, INTEG);

      const items = await refusalItems(await launchWith("registry", { [INTEG]: [theirs] }));
      expect(items.map((e) => [e.field, e.code])).toEqual([
        [`integrations.${INTEG}`, "override_connection_unavailable"],
      ]);
      expect(await db.select().from(runs)).toHaveLength(0);
    });
  });

  describe("a required integration with an emptied connection set", () => {
    const INTEG = "@acme/required-svc";

    // Resolution judges `[]`, not the write: nothing imposes a set here, so it leaves nothing.
    it("refuses `[]` on the required integration as a 409 required_integration_unbound item", async () => {
      await seedConnectionTestIntegration(ctx, INTEG);
      await seedRegistryAgent(
        ctx,
        {
          ...publishedManifest("1.2.3"),
          dependencies: { skills: {}, integrations: { [INTEG]: "^1.0.0" } },
          integrations_configuration: { [INTEG]: { tools: ["search"], required: true } },
        } as unknown as Record<string, unknown>,
        "1.2.3",
      );

      const res = await post({
        source: {
          kind: "registry",
          packageId: "@acme/briefing",
          stage: "published",
          spec: "1.2.3",
        },
        spaceId: ctx.defaultSpaceId,
        input: {},
        connection_overrides: { [INTEG]: [] },
      });

      const problem = await expectProblem(res, 409, { code: "missing_integration_connection" });
      expect(problem.errors).toEqual([
        expect.objectContaining({
          field: `integrations.${INTEG}`,
          code: "required_integration_unbound",
          source: "run_override",
        }),
      ]);
      expect(await db.select().from(runs)).toHaveLength(0);
    });
  });

  describe("a non-required integration nobody connected", () => {
    const INTEG = "@acme/optional-svc";

    it("creates the run without it and names it in warnings", async () => {
      await seedConnectionTestIntegration(ctx, INTEG);
      await seedRegistryAgent(
        ctx,
        {
          ...publishedManifest("1.2.3"),
          dependencies: { skills: {}, integrations: { [INTEG]: "^1.0.0" } },
          integrations_configuration: { [INTEG]: { tools: ["search"] } },
        } as unknown as Record<string, unknown>,
        "1.2.3",
      );

      const res = await post({
        source: {
          kind: "registry",
          packageId: "@acme/briefing",
          stage: "published",
          spec: "1.2.3",
        },
        spaceId: ctx.defaultSpaceId,
        input: {},
      });

      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        id: string;
        warnings: { field: string; code: string }[];
      };
      expect(body.warnings.map((w) => [w.field, w.code])).toEqual([
        [`integrations.${INTEG}`, "not_connected"],
      ]);
      const [run] = await db.select().from(runs).where(eq(runs.id, body.id));
      expect(run!.resolvedConnections).toEqual({ [INTEG]: [] });
      expect(await unboundOnRun(body.id)).toEqual([
        { integration_package_id: INTEG, code: "not_connected", source: null },
      ]);
    });
  });

  // A remote runner calls no server without a credential: such an integration answers as any
  // other with nothing in reach — refused when required, `not_connected` otherwise.
  describe("an integration whose connection is optional, nothing in reach", () => {
    const INTEG = "@acme/browse";

    beforeEach(async () => {
      const manifest = {
        type: "integration",
        schema_version: "0.3",
        name: INTEG,
        version: "1.0.0",
        display_name: "Browse",
        source: {
          kind: "remote",
          remote: { url: "https://mcp.example.com/browse/mcp", transport: "streamable-http" },
        },
        auths: {
          oauth: {
            type: "oauth2",
            authorization_endpoint: "https://idp.example.com/authorize",
            token_endpoint: "https://idp.example.com/token",
            authorized_uris: ["https://mcp.example.com/**"],
            delivery: {
              http: {
                in: "header",
                name: "Authorization",
                prefix: "Bearer ",
                value: "{$credential.access_token}",
              },
            },
          },
        },
        tools_policy: { search: {} },
        _meta: { "dev.appstrate/connection": { requirement: "optional" } },
      };
      await seedPackage({
        id: INTEG,
        orgId: ctx.orgId,
        homeSpaceId: ctx.defaultSpaceId,
        type: "integration",
        source: "local",
        draftManifest: manifest,
      });
      await seedPublishedVersion(INTEG, "1.0.0", { manifest });
      await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, INTEG);
    });

    async function launch(kind: "registry" | "inline", required: boolean) {
      const agent = inlineAgentManifest([INTEG], { required: required ? [INTEG] : [] });
      if (kind === "inline") {
        return post({
          source: { kind: "inline", manifest: agent, prompt: PROMPT },
          spaceId: ctx.defaultSpaceId,
          input: {},
        });
      }
      await seedRegistryAgent(
        ctx,
        {
          ...publishedManifest("1.2.3"),
          dependencies: { skills: {}, ...(agent.dependencies as object) },
          integrations_configuration: agent.integrations_configuration,
        } as unknown as Record<string, unknown>,
        "1.2.3",
      );
      return post({
        source: {
          kind: "registry",
          packageId: "@acme/briefing",
          stage: "published",
          spec: "1.2.3",
        },
        spaceId: ctx.defaultSpaceId,
        input: {},
      });
    }

    for (const kind of ["registry", "inline"] as const) {
      it(`refuses a ${kind} run that requires it (409 not_connected)`, async () => {
        const problem = await expectProblem(await launch(kind, true), 409, {
          code: "missing_integration_connection",
        });
        expect(problem.errors).toEqual([
          expect.objectContaining({
            field: `integrations.${INTEG}`,
            code: "not_connected",
            auth_key: "oauth",
          }),
        ]);
        expect(await db.select().from(runs)).toHaveLength(0);
      });

      it(`starts a ${kind} run without it, warned and recorded not_connected`, async () => {
        const res = await launch(kind, false);
        expect(res.status).toBe(201);
        const body = (await res.json()) as {
          id: string;
          warnings: { field: string; code: string; auth_key?: string }[];
        };
        expect(body.warnings).toEqual([
          expect.objectContaining({
            field: `integrations.${INTEG}`,
            code: "not_connected",
            auth_key: "oauth",
          }),
        ]);
        expect(await unboundOnRun(body.id)).toEqual([
          { integration_package_id: INTEG, code: "not_connected", source: null },
        ]);
      });
    }
  });

  it("rejects `stage: draft` combined with a spec (400)", async () => {
    await seedPublishedAgent(ctx, "1.0.0");
    const res = await post({
      source: {
        kind: "registry",
        packageId: "@acme/briefing",
        stage: "draft",
        spec: "1.0.0",
      },
      spaceId: ctx.defaultSpaceId,
      input: {},
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("draft_with_spec");
  });

  it("rejects a dependency_overrides key the agent does not declare (400)", async () => {
    await seedPublishedAgent(ctx, "1.2.3");

    const res = await post({
      source: { kind: "registry", packageId: "@acme/briefing", stage: "published", spec: "1.2.3" },
      spaceId: ctx.defaultSpaceId,
      input: {},
      // Mirrors the platform run route: the freeze KEY gate runs on remote too.
      // A VERSION value, not `draft`: `draft` is judged earlier, by the
      // authority gate, and would answer 403 before this gate ever ran — which
      // is the right answer to that question and the wrong test for this one.
      dependency_overrides: { "@acme/not-a-dep": "1.0.0" },
    });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { errors?: unknown[] }).errors).toEqual([
      expect.objectContaining({
        field: "dependency_overrides.@acme/not-a-dep",
        code: "undeclared_dependency_override",
      }),
    ]);
  });

  it("rejects a malformed dependency_overrides value (400)", async () => {
    await seedPublishedAgent(ctx, "1.2.3");

    const res = await post({
      source: { kind: "registry", packageId: "@acme/briefing", stage: "published", spec: "1.2.3" },
      spaceId: ctx.defaultSpaceId,
      input: {},
      dependency_overrides: { "@acme/briefing": "not a version!!" },
    });

    await expectRejectedField(res, "dependency_overrides.@acme/briefing");
  });

  it("forwards a declared dependency_overrides onto the run row", async () => {
    // Skill the agent depends on — must exist + be installed so readiness
    // passes and the run reaches the dependency-freeze + row insert.
    await seedPackage({
      orgId: ctx.orgId,
      id: "@acme/helper",
      homeSpaceId: ctx.defaultSpaceId,
      type: "skill",
      draftManifest: {
        name: "@acme/helper",
        display_name: "Helper",
        version: "1.0.0",
        type: "skill",
        schema_version: "0.1",
        author: "tester",
      } as unknown as Record<string, unknown>,
      draftContent: "helper",
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, "@acme/helper");

    // Agent declaring a skill dependency — its id is a valid override KEY.
    const manifest = {
      name: "@acme/briefing",
      display_name: "Briefing Agent",
      version: "2.0.0",
      type: "agent",
      description: "Test agent",
      schema_version: "0.1",
      author: "tester",
      timeout: 300,
      dependencies: { skills: { "@acme/helper": "^1.0.0" }, integrations: {} },
    } as unknown as Record<string, unknown>;
    await seedPackage({
      orgId: ctx.orgId,
      id: "@acme/briefing",
      homeSpaceId: ctx.defaultSpaceId,
      type: "agent",
      draftManifest: manifest,
      draftContent: PROMPT,
    });
    await seedPublishedVersion("@acme/briefing", "2.0.0", { manifest, content: PROMPT });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, "@acme/briefing");

    const res = await post({
      source: { kind: "registry", packageId: "@acme/briefing", stage: "published", spec: "2.0.0" },
      spaceId: ctx.defaultSpaceId,
      input: {},
      dependency_overrides: { "@acme/helper": "draft" },
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string };
    const [run] = await db.select().from(runs).where(eq(runs.id, body.id)).limit(1);
    expect(run!.dependencyOverrides).toEqual({ "@acme/helper": "draft" });
  });

  it("rejects an appfile:// file input with an explanatory 400", async () => {
    await seedFileInputAgent(ctx, "3.0.0");

    const res = await post({
      source: { kind: "registry", packageId: "@acme/briefing", stage: "published", spec: "3.0.0" },
      spaceId: ctx.defaultSpaceId,
      input: { file: "appfile://file_abc123" },
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string; detail?: string; param?: string };
    expect(body.code).toBe("invalid_request");
    expect(body.param).toBe("input.file");
    // The message must explain WHY (remote host) and point at the fix (data:).
    expect(body.detail).toContain("not supported on remote runs");
    expect(body.detail).toContain("data:");
  });

  it("rejects an upload:// file input with an explanatory 400", async () => {
    await seedFileInputAgent(ctx, "3.0.0");

    const res = await post({
      source: { kind: "registry", packageId: "@acme/briefing", stage: "published", spec: "3.0.0" },
      spaceId: ctx.defaultSpaceId,
      input: { file: "upload://upl_abc123" },
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string; detail?: string; param?: string };
    expect(body.code).toBe("invalid_request");
    expect(body.param).toBe("input.file");
    expect(body.detail).toContain("not supported on remote runs");
  });

  it("passes the file-input gate for a self-contained data: URI", async () => {
    await seedFileInputAgent(ctx, "3.0.0");

    const res = await post({
      source: { kind: "registry", packageId: "@acme/briefing", stage: "published", spec: "3.0.0" },
      spaceId: ctx.defaultSpaceId,
      input: { file: "data:application/pdf;name=report.pdf;base64,JVBERi0=" },
    });

    // `data:` is self-contained (the remote runner materializes it itself), so
    // it must NOT trip the platform-stored-file gate — remote run creation has
    // no downstream launch step, so the request goes all the way to 201.
    expect(res.status).toBe(201);
  });

  describe.each(["registry", "inline"])("message (%s source)", (kind) => {
    const declaring = (message: object | null, input?: object) => ({
      ...publishedManifest("4.0.0"),
      ...(message && { _meta: { "dev.appstrate/interaction": { message } } }),
      ...(input && { input: { schema: { type: "object", ...input } } }),
    });
    async function launch(manifest: Record<string, unknown>, body: object) {
      if (kind === "registry") await seedRegistryAgent(ctx, manifest, "4.0.0");
      const source =
        kind === "registry"
          ? { kind, packageId: "@acme/briefing" }
          : { kind, manifest, prompt: PROMPT };
      return post({ source, spaceId: ctx.defaultSpaceId, ...body });
    }
    const TOPIC = { properties: { topic: { type: "string" } }, required: ["topic"] };

    it.each([
      ["a text, to the letter", { text: " Résume le document \n" }],
      ["a text that reads as the parameters", { text: '{"topic":"Autre"}' }],
    ])("records %s, apart from the parameters", async (_, message) => {
      const input = { topic: "Mars" };
      const res = await launch(declaring({ required: true }, TOPIC), { message, input });
      expect(res.status).toBe(201);
      const [run] = await db.select().from(runs);
      expect(run).toMatchObject({
        id: ((await res.json()) as { id: string }).id,
        message: { ...message, files: [] },
        messageAuthored: false,
        input,
      });
    });

    it.each([{ text: " \n" }, {}])("takes %j for no message", async (message) => {
      expect((await launch(declaring(null), { message })).status).toBe(201);
      expect(await db.select().from(runs)).toMatchObject([
        { message: null, messageAuthored: null },
      ]);
    });

    it.each<[string, object | null, object, string, string | undefined]>([
      ["agent_takes_no_message", null, { message: { text: "Go" } }, "message", "`topic`"],
      ["message_required", { required: true, attachments: true }, {}, "message", "with a text."],
      ["message_required", { required: true }, { message: { text: " " } }, "message", undefined],
      [
        "message_too_large",
        {},
        { message: { text: "a".repeat(256 * 1024 + 1) } },
        "message",
        "262144",
      ],
    ])("answers %s, and leaves nothing behind", async (code, message, body, param, detail) => {
      const res = await launch(declaring(message, { properties: TOPIC.properties }), body);
      expect(await expectProblem(res, 400)).toMatchObject({
        code,
        param,
        detail: expect.stringContaining(detail ?? ""),
      });
      expect(await db.select().from(runs)).toEqual([]);
      expect(await db.select().from(packages).where(eq(packages.ephemeral, true))).toEqual([]);
    });

    it("refuses its files, which would never reach the caller's host", async () => {
      const res = await launch(declaring({ attachments: true }), {
        message: { text: "Go", files: ["appfile://file_abc123"] },
      });
      expect(await res.clone().text()).toContain("workspace the platform does not provision");
      await expectRejectedField(res, "message.files");
      expect(await db.select().from(runs)).toEqual([]);
    });
  });

  // Both source variants are `.strict()`: a model pin this route does not
  // read is a 400, never a pin silently dropped from the run.
  it("rejects `source.modelId` on the registry shape with 400", async () => {
    await seedPublishedAgent(ctx, "1.2.3");

    const res = await post({
      source: {
        kind: "registry",
        packageId: "@acme/briefing",
        stage: "published",
        spec: "1.2.3",
        modelId: "gpt-4o",
      },
      spaceId: ctx.defaultSpaceId,
      input: {},
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string; detail?: string };
    expect(body.code).toBe("validation_failed");
    expect(body.detail).toContain("modelId");

    // Nothing was created — the body never reached run creation.
    const created = await db.select({ id: runs.id }).from(runs);
    expect(created).toHaveLength(0);
  });

  it("rejects `source.modelId` on the inline shape with 400", async () => {
    const res = await post({
      source: {
        kind: "inline",
        manifest: publishedManifest("0.0.1"),
        prompt: PROMPT,
        modelId: "gpt-4o",
      },
      spaceId: ctx.defaultSpaceId,
      input: {},
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string; detail?: string };
    expect(body.code).toBe("validation_failed");
    expect(body.detail).toContain("modelId");

    // No shadow package leaked either — the reject happens at body parsing.
    const ephemerals = await db
      .select({ id: packages.id })
      .from(packages)
      .where(eq(packages.ephemeral, true));
    expect(ephemerals).toHaveLength(0);
  });

  it.each([
    ["registry", () => ({ kind: "registry", packageId: "@acme/briefing", stage: "published" })],
    ["inline", () => ({ kind: "inline", manifest: publishedManifest("0.0.1"), prompt: PROMPT })],
  ])("rejects an unknown `source` field on the %s shape", async (_shape, source) => {
    await seedPublishedAgent(ctx, "1.2.3");

    const res = await post({
      source: { ...source(), nope: "x" },
      spaceId: ctx.defaultSpaceId,
      input: {},
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string; detail?: string };
    expect(body.code).toBe("validation_failed");
    expect(body.detail).toContain("nope");
    expect(await db.select({ id: runs.id }).from(runs)).toHaveLength(0);
  });

  it("carries an author default into the run the inline shape creates", async () => {
    // Regression: the inline preflight used to validate the RESOLVED input
    // and return the RAW body, so a required field satisfied only by a schema
    // `default` passed the gate and reached the runner absent. Assert on what
    // the run actually stores, not on the validation verdict — the whole
    // defect is that the two disagreed.
    const res = await post({
      source: {
        kind: "inline",
        manifest: {
          ...publishedManifest("0.0.1"),
          input: {
            schema: {
              type: "object",
              required: ["tone"],
              properties: { tone: { type: "string", default: "formal" } },
            },
          },
        },
        prompt: PROMPT,
      },
      spaceId: ctx.defaultSpaceId,
      input: {},
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string };
    const [run] = await db.select().from(runs).where(eq(runs.id, body.id)).limit(1);
    expect(run!.input).toEqual({ tone: "formal" });
  });

  // ─── Locked input fields on the remote registry launch ───
  //
  // `POST /api/runs/remote` does not go through `launchRun`: it passes the
  // settings in force into `resolveParameters` itself (`routes/runs-remote.ts`).
  // Nothing else in this suite touches locks — delete the `settings` argument
  // and the file still compiles, every other case here still passes, and a CLI
  // or GitHub-Action runner silently overrides a field an admin pinned for the
  // space.
  describe("locked input fields", () => {
    const LOCKED_VERSION = "4.0.0";

    /** Publish a two-field agent and pin `tone` to "formal" in the space. */
    async function seedLockedToneAgent() {
      await seedRegistryAgent(
        ctx,
        {
          ...publishedManifest(LOCKED_VERSION),
          input: {
            schema: {
              type: "object",
              properties: { tone: { type: "string" }, topic: { type: "string" } },
            },
          },
        } as unknown as Record<string, unknown>,
        LOCKED_VERSION,
      );
      await updateSpacePackage(
        PLATFORM_WRITER,
        { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
        "@acme/briefing",
        { inputSettings: { values: { tone: "formal" }, locked: ["tone"] } },
      );
    }

    function launch(input: Record<string, unknown>) {
      return post({
        source: {
          kind: "registry",
          packageId: "@acme/briefing",
          stage: "published",
          spec: LOCKED_VERSION,
        },
        spaceId: ctx.defaultSpaceId,
        input,
      });
    }

    it("refuses a remote launch that sets a locked field", async () => {
      await seedLockedToneAgent();

      const res = await launch({ tone: "casual" });
      expect(res.status).toBe(400);
      expect((await res.json()) as { code?: string }).toMatchObject({
        code: "locked_input_field",
      });
      // Nothing was launched behind the refusal.
      expect(await db.select({ id: runs.id }).from(runs)).toHaveLength(0);
    });

    it("accepts an unlocked field and runs with the pinned value (control)", async () => {
      await seedLockedToneAgent();

      // Same agent, same space, an input the admin did NOT lock — so the
      // refusal above is the lock, not a blanket "remote runs ignore input".
      const res = await launch({ topic: "quarterly numbers" });
      expect(res.status).toBe(201);
      const { id } = (await res.json()) as { id: string };
      const [run] = await db.select().from(runs).where(eq(runs.id, id)).limit(1);
      expect(run!.input).toEqual({ tone: "formal", topic: "quarterly numbers" });
    });
  });

  it("accepts an integrity hint without rejecting on drift", async () => {
    await seedPublishedAgent(ctx, "1.2.3");
    const res = await post({
      source: {
        kind: "registry",
        packageId: "@acme/briefing",
        stage: "published",
        spec: "1.2.3",
        integrity: "sha256-totally-bogus-hint",
      },
      spaceId: ctx.defaultSpaceId,
      input: {},
    });
    // Drift hint is observational only — the run still succeeds.
    expect(res.status).toBe(201);
  });
});

describe("POST /api/runs/remote — runner protocol version", () => {
  let ctx: TestContext;
  const launchBody = () =>
    JSON.stringify({
      source: { kind: "registry", packageId: "@acme/briefing", stage: "published", spec: "1.2.3" },
      spaceId: ctx.defaultSpaceId,
      input: {},
    });
  const launch = (protocol: Record<string, string>) =>
    app.request("/api/runs/remote", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json", ...protocol },
      body: launchBody(),
    });

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "acme" });
    await seedPublishedAgent(ctx, "1.2.3");
  });

  it("refuses a launch without the header, naming the update, and creates no run", async () => {
    const problem = await expectProblem(await launch({}), 400, {
      code: "runner_protocol_mismatch",
      param: RUNNER_PROTOCOL_HEADER,
    });
    expect(problem.detail).toContain("appstrate self-update");
    expect(await db.select({ id: runs.id }).from(runs)).toEqual([]);
  });

  it("refuses a launch speaking another version, and creates no run", async () => {
    const other = String(Number(RUNNER_PROTOCOL_VERSION) + 1);
    const problem = await expectProblem(await launch({ [RUNNER_PROTOCOL_HEADER]: other }), 400, {
      code: "runner_protocol_mismatch",
    });
    expect(problem.detail).toContain(`runner protocol ${other}`);
    expect(await db.select({ id: runs.id }).from(runs)).toEqual([]);
  });

  it("refuses a launch speaking a released protocol before this one", async () => {
    expect(RUNNER_PROTOCOL_VERSION).toBe("3");
    for (const released of ["1", "2"]) {
      const problem = await expectProblem(
        await launch({ [RUNNER_PROTOCOL_HEADER]: released }),
        400,
        { code: "runner_protocol_mismatch" },
      );
      expect(problem.detail).toContain(`runner protocol ${released}`);
    }
    expect(await db.select({ id: runs.id }).from(runs)).toEqual([]);
  });

  it("creates the run for this platform's version", async () => {
    expect((await launch({ ...RUNNER_PROTOCOL_HEADERS })).status).toBe(201);
    expect(await db.select({ id: runs.id }).from(runs)).toHaveLength(1);
  });

  it("refuses a sink call without the header", async () => {
    const created = (await (await launch({ ...RUNNER_PROTOCOL_HEADERS })).json()) as {
      id: string;
      secret: string;
    };
    const post = async (runId: string, secret: string, protocol: Record<string, string>) => {
      const body = JSON.stringify(
        buildCloudEventEnvelope({
          event: transcriptEntryEvent(runId, transcriptStep("log", "info", { message: "hi" })),
          sequence: 1,
          id: `msg_${crypto.randomUUID()}`,
        }),
      );
      const signed = signFresh({ body, secret });
      return app.request(`/api/runs/${runId}/events`, {
        method: "POST",
        headers: { ...signed, "Content-Type": "application/cloudevents+json", ...protocol },
        body,
      });
    };

    await expectProblem(await post(created.id, created.secret, {}), 400, {
      code: "runner_protocol_mismatch",
    });
    await expectProblem(
      await post(created.id, created.secret, { [RUNNER_PROTOCOL_HEADER]: "1" }),
      400,
      { code: "runner_protocol_mismatch" },
    );
    expect((await post(created.id, created.secret, { ...RUNNER_PROTOCOL_HEADERS })).status).toBe(
      200,
    );
  });
});
