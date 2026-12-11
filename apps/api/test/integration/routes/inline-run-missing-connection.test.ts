// SPDX-License-Identifier: Apache-2.0

/**
 * POST /api/runs/inline (+ /inline/validate) — connection disambiguation.
 *
 * The sibling suite `runs-missing-connection.test.ts` pins the same
 * contract for the cataloged agent route. This one exists because the inline
 * route reaches the readiness gate through a DIFFERENT path: its preflight
 * runs BEFORE `parseRequestInput`, so the caller's `connection_overrides` only
 * reach the resolver if the inline body schema declares the field AND
 * `runInlinePreflight` forwards it as the launch override. While that wiring was
 * missing, an inline caller facing >1 candidate connection could never escape
 * the 409 — the picker had a remedy the route refused to accept. That is the
 * chat/MCP `run_and_wait` path, so the loop was unexitable there too.
 *
 * Covered here:
 *   - >1 candidate + no pick        → 409 must_choose_connection (unchanged)
 *   - >1 candidate + a valid pick   → launch, and the persisted run row carries
 *                                     both `connection_overrides` and the
 *                                     matching `resolved_connections` snapshot
 *   - /inline/validate parity       → same verdict as the launch, both ways
 *   - >1 candidate + a pick of BOTH → launch, both connections bound
 *   - empty connection id           → 400 from the shared inline body schema, on
 *                                     BOTH routes, declared integration or not
 *                                     (`parseRequestInput` cannot own this here:
 *                                     it runs after the preflight on the launch
 *                                     route and not at all on validate)
 *   - non-required, not connected   → launch 201 / validate 200 with a
 *                                     `not_connected` warning
 *   - `[]` override                 → binds none on a non-required integration
 *                                     (`integration_unbound`), 400 on a `required` one
 */

import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from "bun:test";
import { eq } from "drizzle-orm";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  createTestContext,
  authHeaders,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import { runs } from "@appstrate/db/schema";
import {
  inlineAgentManifest as inlineManifest,
  seedConnectionTestIntegration,
  seedIntegrationConnection,
  seedDefaultOrgModel,
  waitForRunPipelineSettled,
} from "../../helpers/run-connection-fixtures.ts";
import { useFakeSandboxBackend, type FakeSandbox } from "../../helpers/fake-sandbox.ts";
import { seedPackage, seedPublishedVersion } from "../../helpers/seed.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import { localIntegrationManifest } from "../../helpers/integration-manifests.ts";
import { RUN_CONNECT_OFFERS_HEADER } from "@appstrate/core/run-and-wait-client";
import { readConnectToken } from "../../../src/services/connect/connect-session.ts";

const app = getTestApp();

/** The instance's sandbox backend for these launches: their agents declare a local integration. */
let fakeSandbox: FakeSandbox | undefined;

const INTEGRATION = "@inlineconn/svc";

interface ValidationFieldError {
  field?: string;
  param?: string;
  code: string;
  title?: string;
  message: string;
  auth_key?: string;
  required_scopes?: string[];
  candidate_connections?: {
    id: string;
    label: string | null;
    account_id: string;
    owned_by_actor: boolean;
    needs_reconnection: boolean;
  }[];
  connect_url?: string;
  expiresAt?: string;
  packageId?: string;
}

interface ProblemDetails {
  title?: string;
  status?: number;
  code?: string;
  detail?: string;
  param?: string;
  errors?: ValidationFieldError[];
  version_ref?: string;
}

describe("POST /api/runs/inline — connection_overrides disambiguation", () => {
  let ctx: TestContext;

  beforeAll(() => {
    fakeSandbox = useFakeSandboxBackend();
  });

  afterAll(() => {
    fakeSandbox?.close();
  });

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "inlineconn" });
  });

  // Drain in `afterEach`, never at the tail of a test body: the trigger is
  // fire-and-forget, so a FAILING assertion would skip the drain and leave the
  // pipeline's background writes racing the next test's `truncateAll()` — one
  // red test would cascade into unrelated FK failures.
  afterEach(waitForRunPipelineSettled);

  const seedIntegration = (id: string) => seedConnectionTestIntegration(ctx, id);
  const seedConnection = (integrationId: string) => seedIntegrationConnection(ctx, integrationId);
  const seedDefaultModel = () => seedDefaultOrgModel(ctx);

  async function post(path: string, body: unknown) {
    return app.request(path, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("returns 409 must_choose_connection when the actor has >1 candidate and sends no pick", async () => {
    await seedIntegration(INTEGRATION);
    const conn1 = await seedConnection(INTEGRATION);
    const conn2 = await seedConnection(INTEGRATION);

    const res = await post("/api/runs/inline", {
      manifest: inlineManifest([INTEGRATION]),
      prompt: "do the thing",
    });

    expect(res.status).toBe(409);
    const body = (await res.json()) as ProblemDetails;
    expect(body.code).toBe("missing_integration_connection");
    // The posted definition runs as the shadow's draft.
    expect(body.version_ref).toBe("draft");

    const err = body.errors!.find((e) => e.field === `integrations.${INTEGRATION}`);
    expect(err).toBeDefined();
    expect(err!.code).toBe("must_choose_connection");
    // The remedy the caller is handed — it must be actionable on THIS route.
    expect(err!.candidate_connections!.map((c) => c.id).sort()).toEqual([conn1, conn2].sort());
  });

  it("launches when connection_overrides names a candidate, persisting the pick and its snapshot", async () => {
    await seedIntegration(INTEGRATION);
    await seedDefaultModel();
    const picked = await seedConnection(INTEGRATION);
    // Second candidate — its existence is what makes the resolver enter
    // must_choose; the pick must silence it.
    await seedConnection(INTEGRATION);

    const res = await post("/api/runs/inline", {
      manifest: inlineManifest([INTEGRATION]),
      prompt: "do the thing",
      connection_overrides: { [INTEGRATION]: [picked] },
    });

    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string };
    expect(created.id).toStartWith("run_");

    const [row] = await db.select().from(runs).where(eq(runs.id, created.id));
    expect(row).toBeDefined();
    // Run-override audit trail — what the caller asked for.
    expect(row!.connectionOverrides).toEqual({ [INTEGRATION]: [picked] });
    // …and the resolver snapshot the spawn loader + MITM refresh read back.
    expect(row!.resolvedConnections).toMatchObject({
      [INTEGRATION]: [{ connectionId: picked }],
    });
  });

  it("binds BOTH candidates when connection_overrides names them both", async () => {
    await seedIntegration(INTEGRATION);
    await seedDefaultModel();
    const a = await seedIntegrationConnection(ctx, INTEGRATION, { label: "web-1" });
    const b = await seedIntegrationConnection(ctx, INTEGRATION, { label: "db" });

    const res = await post("/api/runs/inline", {
      manifest: inlineManifest([INTEGRATION]),
      prompt: "do the thing",
      connection_overrides: { [INTEGRATION]: [a, b] },
    });

    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string };
    const [row] = await db.select().from(runs).where(eq(runs.id, created.id));
    expect(row!.connectionOverrides).toEqual({ [INTEGRATION]: [a, b] });
    expect(row!.resolvedConnections![INTEGRATION]!.map((c) => c.connectionId)).toEqual([a, b]);
  });

  it("resolves an UPPERCASE connection id — the schema folds it before the resolver", async () => {
    // `z.uuid()` accepts either case; Postgres stores and returns the lower
    // one, and the resolver keys its lookup on what the database returned. An
    // unfolded id would 409 `override_connection_unavailable` instead.
    await seedIntegration(INTEGRATION);
    await seedDefaultModel();
    const picked = await seedConnection(INTEGRATION);
    await seedConnection(INTEGRATION);

    const res = await post("/api/runs/inline", {
      manifest: inlineManifest([INTEGRATION]),
      prompt: "do the thing",
      connection_overrides: { [INTEGRATION]: [picked.toUpperCase()] },
    });

    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string };
    const [row] = await db.select().from(runs).where(eq(runs.id, created.id));
    expect(row!.connectionOverrides).toEqual({ [INTEGRATION]: [picked] });
    expect(row!.resolvedConnections![INTEGRATION]!.map((c) => c.connectionId)).toEqual([picked]);
  });

  it("POST /api/runs/inline/validate agrees with the launch — pick clears, absence does not", async () => {
    await seedIntegration(INTEGRATION);
    const picked = await seedConnection(INTEGRATION);
    await seedConnection(INTEGRATION);

    // Without a pick the dry-run validator reports the same unresolved
    // integration the launch would refuse — accumulated as a 400.
    const without = await post("/api/runs/inline/validate", {
      manifest: inlineManifest([INTEGRATION]),
      prompt: "do the thing",
    });
    expect(without.status).toBe(400);
    const withoutBody = (await without.json()) as ProblemDetails;
    const err = withoutBody.errors!.find((e) => e.field === `integrations.${INTEGRATION}`);
    expect(err).toBeDefined();
    expect(err!.code).toBe("must_choose_connection");

    // With the pick it reports ready — a validator that disagreed with the
    // launch about connection readiness would be worse than none.
    const withPick = await post("/api/runs/inline/validate", {
      manifest: inlineManifest([INTEGRATION]),
      prompt: "do the thing",
      connection_overrides: { [INTEGRATION]: [picked] },
    });
    expect(withPick.status).toBe(200);
    expect(await withPick.json()).toEqual({ valid: true, warnings: [] });
  });

  // ─── A non-required integration nobody connected ───────────
  describe("non-required integration with no connection", () => {
    it("launches with a not_connected warning, binding none", async () => {
      await seedIntegration(INTEGRATION);
      await seedDefaultModel();

      const res = await app.request("/api/runs/inline", {
        method: "POST",
        headers: {
          ...authHeaders(ctx),
          "Content-Type": "application/json",
          [RUN_CONNECT_OFFERS_HEADER]: "1",
        },
        body: JSON.stringify({ manifest: inlineManifest([INTEGRATION]), prompt: "do the thing" }),
      });

      expect(res.status).toBe(201);
      const created = (await res.json()) as { id: string; warnings: ValidationFieldError[] };
      expect(created.warnings).toHaveLength(1);
      // The lone api_key auth is the connect target, as on the required twin…
      expect(created.warnings[0]).toMatchObject({
        field: `integrations.${INTEGRATION}`,
        code: "not_connected",
        auth_key: "primary",
      });
      expect(created.warnings[0]!.required_scopes).toBeUndefined();
      // …but no link is minted for a non-oauth2 auth, even opted in.
      expect(created.warnings[0]!.connect_url).toBeUndefined();
      const [row] = await db.select().from(runs).where(eq(runs.id, created.id));
      expect(row!.resolvedConnections).toEqual({ [INTEGRATION]: [] });
    });

    it("validates with the same warning", async () => {
      await seedIntegration(INTEGRATION);

      const res = await post("/api/runs/inline/validate", {
        manifest: inlineManifest([INTEGRATION]),
        prompt: "do the thing",
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { valid: true; warnings: ValidationFieldError[] };
      expect(body.valid).toBe(true);
      expect(body.warnings.map((w) => [w.field, w.code])).toEqual([
        [`integrations.${INTEGRATION}`, "not_connected"],
      ]);
    });

    it("refuses the same agent when it marks the integration required", async () => {
      await seedIntegration(INTEGRATION);

      const res = await post("/api/runs/inline", {
        manifest: inlineManifest([INTEGRATION], { required: [INTEGRATION] }),
        prompt: "do the thing",
      });

      expect(res.status).toBe(409);
      const body = (await res.json()) as ProblemDetails;
      expect(body.errors!.map((e) => e.code)).toEqual(["not_connected"]);
      expect(await db.select().from(runs)).toHaveLength(0);
    });
  });

  // ─── Explicit none ───────────
  describe("connection_overrides naming no connection", () => {
    it("starts a non-required integration with none bound, even with a connection to fall back on", async () => {
      await seedIntegration(INTEGRATION);
      await seedDefaultModel();
      await seedConnection(INTEGRATION);

      const res = await post("/api/runs/inline", {
        manifest: inlineManifest([INTEGRATION]),
        prompt: "do the thing",
        connection_overrides: { [INTEGRATION]: [] },
      });

      expect(res.status).toBe(201);
      const created = (await res.json()) as { id: string; warnings: ValidationFieldError[] };
      // Still reported so the launcher sees it, with no connect target: the absence was chosen.
      expect(created.warnings).toHaveLength(1);
      expect(created.warnings[0]).toMatchObject({
        field: `integrations.${INTEGRATION}`,
        code: "integration_unbound",
        source: "run_override",
      });
      expect(created.warnings[0]!.auth_key).toBeUndefined();
      expect(created.warnings[0]!.required_scopes).toBeUndefined();
      const [row] = await db.select().from(runs).where(eq(runs.id, created.id));
      expect(row!.connectionOverrides).toEqual({ [INTEGRATION]: [] });
      expect(row!.resolvedConnections).toEqual({ [INTEGRATION]: [] });
    });

    // Not a static refusal of the key: resolution judges `[]` (under an imposed set it adds
    // nothing), so both doors answer the resolver's verdict, the launch as its 409.
    it.each([
      ["/api/runs/inline", 409, "missing_integration_connection"],
      ["/api/runs/inline/validate", 400, "validation_failed"],
    ])("refuses on %s when the integration is required (%i)", async (path, status, code) => {
      await seedIntegration(INTEGRATION);
      await seedConnection(INTEGRATION);

      const res = await post(path, {
        manifest: inlineManifest([INTEGRATION], { required: [INTEGRATION] }),
        prompt: "do the thing",
        connection_overrides: { [INTEGRATION]: [] },
      });

      expect(res.status).toBe(status);
      const body = (await res.json()) as Omit<ProblemDetails, "errors"> & {
        errors: { field: string; code: string; source?: string }[];
      };
      expect(body.code).toBe(code);
      expect(body.errors.map((e) => [e.field, e.code, e.source])).toEqual([
        [`integrations.${INTEGRATION}`, "required_integration_unbound", "run_override"],
      ]);
      expect(await db.select().from(runs)).toHaveLength(0);
    });
  });

  // An empty connection id is falsy at the resolver's `resolveOne`, so the
  // override layer is skipped and readiness answers 409 — which is why this
  // guard cannot live downstream of the preflight. It is enforced on the shared
  // inline body schema so BOTH routes answer identically, and it must fire even
  // when the manifest declares the integration (the case where readiness would
  // otherwise get there first).
  describe.each([
    ["/api/runs/inline", "launch"],
    ["/api/runs/inline/validate", "validate"],
  ])("empty connection id on %s (%s)", (path) => {
    it("400s with the offending entry named, with no integration declared", async () => {
      const res = await post(path, {
        manifest: inlineManifest(),
        prompt: "do the thing",
        connection_overrides: { [INTEGRATION]: [""] },
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as ProblemDetails;
      const err = body.errors!.find((e) => e.field === `connection_overrides.${INTEGRATION}[0]`);
      expect(err).toBeDefined();
      // Pinned to the uuid check's code so a schema loosened to plain `z.string()`
      // fails here rather than silently launching: with no integration declared
      // there is no readiness error to take its place.
      expect(err!.code).toBe("invalid_format");

      // No run row and no shadow package leaked from the rejected request.
      expect(await db.select().from(runs)).toHaveLength(0);
    });

    it("400s with the offending entry named even when the integration IS declared", async () => {
      await seedIntegration(INTEGRATION);
      await seedConnection(INTEGRATION);
      await seedConnection(INTEGRATION);

      const res = await post(path, {
        manifest: inlineManifest([INTEGRATION]),
        prompt: "do the thing",
        connection_overrides: { [INTEGRATION]: [""] },
      });

      // Deterministically the body guard, NOT the 409 readiness would-be
      // answer: the parse happens before the preflight ever runs.
      expect(res.status).toBe(400);
      const body = (await res.json()) as ProblemDetails;
      expect(body.code).not.toBe("missing_integration_connection");
      expect(body.errors!.some((e) => e.field === `connection_overrides.${INTEGRATION}[0]`)).toBe(
        true,
      );

      expect(await db.select().from(runs)).toHaveLength(0);
    });
  });

  // ─── Connect-offer relay (#1207) ───────────
  //
  // The inline route is the one the chat's `run_and_wait` actually launches
  // through, so the relay has to reach the fail-fast preflight and not just the
  // cataloged-agent route. `/inline/validate` is the deliberate exception: it
  // launches nothing, and a dry run must not burn a single-use capability.
  describe("connect_url relay", () => {
    const OAUTH_INTEGRATION = "@inlineconn/oauth-svc";

    function oauthManifest() {
      return localIntegrationManifest({
        name: OAUTH_INTEGRATION,
        version: "1.0.0",
        auths: {
          primary: {
            type: "oauth2",
            authorizationEndpoint: "https://provider.example.com/authorize",
            tokenEndpoint: "https://provider.example.com/token",
            requiredScopes: ["base"],
          },
        },
        tools_policy: { search: { required_scopes: { primary: ["search.read"] } } },
      }) as unknown as Record<string, unknown>;
    }

    async function seedOauthIntegration() {
      await seedPackage({
        id: OAUTH_INTEGRATION,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        type: "integration",
        source: "local",
        draftManifest: oauthManifest(),
      });
      await seedPublishedVersion(OAUTH_INTEGRATION, "1.0.0", { manifest: oauthManifest() });
      await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, OAUTH_INTEGRATION);
    }

    async function launch(
      path: string,
      headers: Record<string, string>,
      opts: { required: boolean } = { required: true },
    ) {
      return app.request(path, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json", ...headers },
        body: JSON.stringify({
          manifest: inlineManifest(
            [OAUTH_INTEGRATION],
            opts.required ? { required: [OAUTH_INTEGRATION] } : {},
          ),
          prompt: "do the thing",
        }),
      });
    }

    // The offer's full wire shape (`packageId`, `expiresAt`, the permission
    // gate, the non-oauth2 refusal) is the mint's own contract and is pinned
    // once, on the cataloged-agent route in the sibling suite. What is proven
    // HERE is only what that suite cannot: that this route reaches the same
    // mint, with this route's own actor and space in the claims.
    it("routes the launch through the same mint when the caller opts in", async () => {
      await seedOauthIntegration();

      const res = await launch("/api/runs/inline", { [RUN_CONNECT_OFFERS_HEADER]: "1" });
      expect(res.status).toBe(409);
      const body = (await res.json()) as ProblemDetails;
      const err = body.errors!.find((e) => e.field === `integrations.${OAUTH_INTEGRATION}`)!;
      expect(err.code).toBe("not_connected");
      expect(err.connect_url).toStartWith("http");

      // A URL that opens is worthless if it asks for the wrong scopes on the
      // wrong auth in the wrong space — the claims are the security-relevant
      // output, and the manifest here selects `search`, whose
      // `required_scopes.primary` is `search.read`.
      const token = new URL(err.connect_url!).searchParams.get("token");
      expect(readConnectToken(token!)).toMatchObject({
        org_id: ctx.orgId,
        space_id: ctx.defaultSpaceId,
        user_id: ctx.user.id,
        package_id: OAUTH_INTEGRATION,
        auth_key: "primary",
        scopes: ["search.read"],
      });

      // Refused before any durable side effect, link or no link.
      expect(await db.select().from(runs)).toHaveLength(0);
    });

    it("mints nothing on the launch route without the header", async () => {
      await seedOauthIntegration();

      const res = await launch("/api/runs/inline", {});
      expect(res.status).toBe(409);
      const body = (await res.json()) as ProblemDetails;
      const err = body.errors!.find((e) => e.field === `integrations.${OAUTH_INTEGRATION}`)!;
      expect(err.connect_url).toBeUndefined();
    });

    it("carries connect_url on the not_connected warning of a non-required integration", async () => {
      await seedOauthIntegration();
      await seedDefaultModel();

      const res = await launch(
        "/api/runs/inline",
        { [RUN_CONNECT_OFFERS_HEADER]: "1" },
        { required: false },
      );
      expect(res.status).toBe(201);
      const body = (await res.json()) as { warnings: ValidationFieldError[] };
      const warning = body.warnings.find((w) => w.field === `integrations.${OAUTH_INTEGRATION}`)!;
      expect(warning).toMatchObject({
        code: "not_connected",
        auth_key: "primary",
        required_scopes: ["search.read"],
      });
      expect(warning.connect_url).toStartWith("http");
      const token = new URL(warning.connect_url!).searchParams.get("token");
      expect(readConnectToken(token!)).toMatchObject({
        package_id: OAUTH_INTEGRATION,
        auth_key: "primary",
        scopes: ["search.read"],
      });
    });

    it("keeps no connect link in the cached launch an Idempotency-Key replays", async () => {
      await seedOauthIntegration();
      await seedDefaultModel();
      const admin = await memberContext(ctx, "admin");
      const key = crypto.randomUUID();
      const field = `integrations.${OAUTH_INTEGRATION}`;
      const body = JSON.stringify({
        manifest: inlineManifest([OAUTH_INTEGRATION]),
        prompt: "do the thing",
      });
      const launchAs = (who: TestContext, headers: Record<string, string>) =>
        app.request("/api/runs/inline", {
          method: "POST",
          headers: {
            ...authHeaders(who),
            "Content-Type": "application/json",
            "Idempotency-Key": key,
            ...headers,
          },
          body,
        });
      const warningOf = async (res: Response) =>
        ((await res.json()) as { warnings: ValidationFieldError[] }).warnings.find(
          (w) => w.field === field,
        )!;

      const original = await launchAs(ctx, { [RUN_CONNECT_OFFERS_HEADER]: "1" });
      expect(original.status).toBe(201);
      const { id, ...originalBody } = (await original.json()) as {
        id: string;
        warnings: ValidationFieldError[];
      };
      const minted = originalBody.warnings.find((w) => w.field === field)!;
      expect(minted.connect_url).toStartWith("http");
      expect(minted.expiresAt).toBeDefined();

      const replayHeaders: Record<string, string>[] = [{}, { [RUN_CONNECT_OFFERS_HEADER]: "1" }];
      for (const headers of replayHeaders) {
        const replay = await launchAs(ctx, headers);
        expect(replay.status).toBe(201);
        expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
        const warning = await warningOf(replay);
        expect(warning).toMatchObject({ code: "not_connected", auth_key: "primary" });
        expect(warning).not.toHaveProperty("connect_url");
        expect(warning).not.toHaveProperty("expiresAt");
        expect(warning).not.toHaveProperty("packageId");
      }

      // The key is the first caller's: another member sending it launches a run of their own.
      const theirs = await launchAs(admin, {});
      expect(theirs.status).toBe(201);
      expect(theirs.headers.get("Idempotent-Replayed")).toBeNull();
      expect(((await theirs.json()) as { id: string }).id).not.toBe(id);
      expect(await db.select().from(runs)).toHaveLength(2);
    });

    it("stores no 409: a key reuser is judged again and never handed the first caller's link", async () => {
      await seedOauthIntegration();
      const admin = await memberContext(ctx, "admin");
      const key = crypto.randomUUID();
      const field = `integrations.${OAUTH_INTEGRATION}`;
      const body = JSON.stringify({
        manifest: inlineManifest([OAUTH_INTEGRATION], { required: [OAUTH_INTEGRATION] }),
        prompt: "do the thing",
      });
      const launchAs = (who: TestContext, headers: Record<string, string>) =>
        app.request("/api/runs/inline", {
          method: "POST",
          headers: {
            ...authHeaders(who),
            "Content-Type": "application/json",
            "Idempotency-Key": key,
            ...headers,
          },
          body,
        });
      const errorOf = async (res: Response) =>
        ((await res.json()) as ProblemDetails).errors!.find((e) => e.field === field)!;

      const original = await launchAs(ctx, { [RUN_CONNECT_OFFERS_HEADER]: "1" });
      expect(original.status).toBe(409);
      expect((await errorOf(original)).connect_url).toStartWith("http");

      for (const [who, headers] of [
        [admin, {}],
        [ctx, {}],
      ] as const) {
        const retry = await launchAs(who, headers);
        expect(retry.status).toBe(409);
        expect(retry.headers.get("Idempotent-Replayed")).toBeNull();
        const err = await errorOf(retry);
        expect(err).toMatchObject({ code: "not_connected", auth_key: "primary" });
        expect(err).not.toHaveProperty("connect_url");
      }
      expect(await db.select().from(runs)).toHaveLength(0);
    });

    it("never mints on /inline/validate, header or not", async () => {
      await seedOauthIntegration();

      const headerSets: Record<string, string>[] = [{}, { [RUN_CONNECT_OFFERS_HEADER]: "1" }];
      for (const headers of headerSets) {
        const res = await launch("/api/runs/inline/validate", headers);
        // Accumulate mode answers `validation_failed` (400), not the launch
        // route's 409 envelope — the readiness entries ride the same `errors[]`.
        expect(res.status).toBe(400);
        const body = (await res.json()) as ProblemDetails;
        const err = body.errors!.find((e) => e.field === `integrations.${OAUTH_INTEGRATION}`)!;
        expect(err.code).toBe("not_connected");
        expect(err.connect_url).toBeUndefined();
      }
    });
  });
});
