// SPDX-License-Identifier: Apache-2.0

/**
 * The catalog's join from each operation onto the guards of its route, and the
 * hand-written predicates (core, chat capabilities, web chip) pinned to the
 * operations they stand for. Reads the catalog only — no DB.
 */

import { describe, it, expect, spyOn } from "bun:test";
import { Hono, type Context, type Next } from "hono";
import { getTestApp } from "../../../helpers/app.ts";
import { registerTestPlatformApp } from "../../../helpers/platform-app.ts";
import { registerPlatformApp } from "../../../../src/lib/platform-app.ts";
import { getModules } from "../../../../src/lib/modules/module-loader.ts";
import { operationSpaceScope } from "../../../../src/lib/operation-space.ts";
import {
  deriveRouteRequirements,
  isGranted,
  servesOperation,
} from "../../../../src/lib/route-requirements.ts";
import {
  knownSpaceLevelPermissions,
  orgPermissions,
  presetPermissions,
} from "../../../../src/lib/permissions.ts";
import {
  ORG_ROLES,
  SPACE_ROLE_PRESETS,
  withAuthorizedRow,
  canComposeInline,
  canReadRuns,
  canRunAgents,
} from "@appstrate/core/permissions";
import { PACKAGE_TYPE_ROUTE_SEGMENT } from "@appstrate/core/package-files";
import {
  reaches,
  spaceActsInTurn,
  turnCapabilities,
} from "@appstrate/shared-types/chat/capabilities";
import { deriveMcpSurface } from "../../../../src/modules/mcp/tools.ts";
import { mcpSpaceActs } from "../../../../src/modules/mcp/spaces.ts";
import { getCatalog, type CatalogOperation } from "../../../../src/modules/mcp/catalog.ts";
import type { AppEnv } from "../../../../src/types/index.ts";

await registerTestPlatformApp();

function key(op: CatalogOperation): string {
  return `${op.method} ${op.pathTemplate}`;
}

function op(operationId: string): CatalogOperation {
  const found = getCatalog().operations.get(operationId);
  if (!found) throw new Error(`operation \`${operationId}\` is absent from the catalog`);
  return found;
}

describe("getCatalog — the route join", () => {
  it("resolves a requirement for every operation, with no exception", () => {
    // Registration already threw on any unjoined operation; this is the
    // control that it joined a real surface, not an empty one.
    expect(getCatalog().operations.size).toBeGreaterThan(100);
  });

  it("carries a space policy on every catalog entry, including local middleware and module operations", () => {
    for (const entry of getCatalog().operations.values()) {
      expect(entry.spaceScope.kind).toBeDefined();
    }
    for (const id of ["getSpace", "deleteSpace", "convertSpaceToTeam", "sweepPersonalSpace"]) {
      expect(op(id).spaceScope).toEqual({ kind: "organization" });
    }
    expect(op("createOAuthClient").spaceScope).toEqual({
      kind: "resource",
      source: "body",
      parameter: "referencedSpaceId",
      levelParameter: "level",
      spaceLevel: "space",
    });
    expect(op("listAgents").spaceScope).toEqual({ kind: "request" });
    expect(op("getMyContext").spaceScope).toEqual({ kind: "request" });
    expect(op("listSpaceMembers").spaceScope).toEqual({ kind: "target", parameter: "id" });
    expect(op("listOrgRuns").spaceScope).toEqual({ kind: "aggregate" });
    expect(op("listWebhooks").spaceScope).toEqual({
      kind: "resource",
      source: "query",
      parameter: "spaceId",
      allParameter: "all",
      organizationPermission: "org-webhooks:read",
      spacePermission: "webhooks:read",
    });
    expect(op("getOrganization").spaceScope).toEqual({
      kind: "aggregate",
      permission: "members:read",
    });
    expect(op("listModels").spaceScope).toEqual({ kind: "organization" });
    expect(op("integrationsOAuthCallbackForServer").spaceScope).toEqual({ kind: "organization" });
  });

  it("rejects missing, unknown and contradictory module policies at registration", () => {
    const path = "/api/new-module/items";
    const publicPaths = new Set<string>();
    const request = { spec: {}, pathItem: {}, operation: {} };
    for (const declaration of [undefined, { kind: "typo" }]) {
      expect(() =>
        operationSpaceScope("newOperation", path, undefined, declaration, publicPaths, request),
      ).toThrow("newOperation");
    }
    expect(() =>
      operationSpaceScope(
        "newOperation",
        path,
        { kind: "request" },
        { kind: "organization" },
        publicPaths,
        request,
      ),
    ).toThrow("contradicts");
    expect(() =>
      operationSpaceScope(
        "newOperation",
        path,
        undefined,
        { kind: "target", parameter: "id" },
        publicPaths,
        request,
      ),
    ).toThrow("absent");
    expect(() =>
      operationSpaceScope(
        "newOperation",
        path,
        { kind: "target", parameter: "id" },
        undefined,
        publicPaths,
        request,
      ),
    ).toThrow("absent");
  });

  it("checks the source of every space field against the documented request", () => {
    const spec = {
      components: {
        parameters: { Team: { name: "team", in: "path" }, All: { name: "all", in: "query" } },
        requestBodies: {
          Create: {
            content: { "application/json": { schema: { $ref: "#/components/schemas/Create" } } },
          },
        },
        schemas: {
          Create: {
            oneOf: [
              { properties: { level: { const: "org" }, orgOnly: {} } },
              {
                allOf: [
                  { properties: { level: { $ref: "#/components/schemas/Level" } } },
                  { anyOf: [{ $ref: "#/components/schemas/Target" }, { type: "null" }] },
                ],
              },
            ],
          },
          Level: { enum: ["space"] },
          Target: { properties: { team: {}, nested: { properties: { nestedOnly: {} } } } },
        },
      },
    };
    const pathItem = { parameters: [{ $ref: "#/components/parameters/Team" }] };
    const operation = {
      parameters: [{ name: "team", in: "query" }, { $ref: "#/components/parameters/All" }],
      requestBody: { $ref: "#/components/requestBodies/Create" },
    };
    const derive = (declaration: Record<string, unknown>, node: object = operation) =>
      operationSpaceScope("testScope", "/api/test/{team}", undefined, declaration, new Set(), {
        spec,
        pathItem,
        operation: node,
      });
    const target = { kind: "target", parameter: "team" };
    const query = {
      kind: "resource",
      source: "query",
      parameter: "team",
      all_parameter: "all",
      organization_permission: "example:read",
    };
    const body = {
      kind: "resource",
      source: "body",
      parameter: "team",
      level_parameter: "level",
      space_level: "space",
    };
    expect(derive({ kind: "request", parameter: "team" }).kind).toBe("request");
    expect(derive(target).kind).toBe("target");
    expect(derive({ ...target, source: "query" }).kind).toBe("target");
    expect(derive({ ...target, source: "body" }).kind).toBe("target");
    expect(derive(query).kind).toBe("resource");
    expect(derive(body).kind).toBe("resource");
    for (const wrong of [
      { kind: "request", parameter: "nestedOnly" },
      { ...target, parameter: "all" },
      { ...target, source: "query", parameter: "nested" },
      { ...target, source: "body", parameter: "nestedOnly" },
      { ...query, parameter: "missingFilter" },
      { ...query, all_parameter: "missingAll" },
      { ...body, parameter: "orgOnly" },
      { ...body, level_parameter: "missingLevel" },
      { ...body, space_level: "missingValue" },
    ]) {
      expect(() => derive(wrong)).toThrow("testScope");
    }
    expect(() => derive({ ...target, source: "query" }, {})).toThrow("team");
    expect(() =>
      derive(
        { ...target, source: "body" },
        {
          requestBody: { $ref: "#/components/requestBodies/Missing" },
        },
      ),
    ).toThrow("team");
    expect(() =>
      operationSpaceScope("testScope", "/api/test/{team}", undefined, target, new Set(), {
        spec,
        pathItem: {},
        operation,
      }),
    ).toThrow("team");
  });

  it("declares the personal defaults and requires the body field a conditional one reads", () => {
    for (const id of [
      "initiateIntegrationConnect",
      "initiateIntegrationOAuth",
      "importIntegrationConnection",
    ]) {
      expect(op(id).spaceScope).toEqual({
        kind: "request",
        default: { personal: "fallback", when: { field: "connection_id", absent: true } },
      });
    }
    expect(op("getIntegration").spaceScope).toEqual({
      kind: "request",
      default: { personal: "fallback" },
    });
    expect(op("createRemoteRun").spaceScope).toMatchObject({
      default: { personal: "first", when: { field: "source.kind", equals: "inline" } },
    });
    const derive = (properties: Record<string, unknown>) =>
      operationSpaceScope(
        "testDefault",
        "/api/new-module/items",
        undefined,
        {
          kind: "request",
          default: { personal: "fallback", when: { field: "connection_id", absent: true } },
        },
        new Set(),
        {
          spec: {},
          pathItem: {},
          operation: {
            requestBody: { content: { "application/json": { schema: { properties } } } },
          },
        },
      );
    expect(derive({ connection_id: {}, scopes: {} }).kind).toBe("request");
    expect(() => derive({ scopes: {} })).toThrow(/testDefault.*connection_id/);
  });

  it("refuses to register a module naming an undocumented space field and keeps the live catalog", () => {
    const module = getModules().get("webhooks")!;
    const paths = module.openApiPaths!();
    const catalog = getCatalog();
    const webhooks = paths["/api/webhooks"] as { post: Record<string, unknown> };
    const override = spyOn(module, "openApiPaths").mockReturnValue({
      ...paths,
      "/api/webhooks": {
        ...webhooks,
        post: {
          ...webhooks.post,
          "x-appstrate-space": { kind: "target", source: "body", parameter: "spaceTypo" },
        },
      },
    });
    try {
      expect(() => registerPlatformApp(getTestApp())).toThrow(/createWebhook.*spaceTypo/);
      expect(getCatalog()).toBe(catalog);
    } finally {
      override.mockRestore();
    }
  });

  it("requires a row-checked terminal wherever a resource:row operation can dispatch", () => {
    const ordinary = (c: Context<AppEnv>) => c.json({ ok: true });
    for (const path of [
      "/api/webhooks/:id",
      "/api/webhooks/literal",
      "/api/webhooks/:id{[a-z]+}",
    ]) {
      const app = new Hono<AppEnv>();
      app.get(path, ordinary);
      app.route("/", getTestApp());
      expect(() => registerPlatformApp(app)).toThrow(
        /withAuthorizedRow|Inconsistent row authorization/,
      );
    }
    // Conversely a checked terminal cannot advertise an organization-only operation.
    const app = new Hono<AppEnv>();
    app.get(
      "/api/models",
      withAuthorizedRow(async (_c: Context<AppEnv>) => ({ spaceId: null }), ordinary),
    );
    app.route("/", getTestApp());
    expect(() => registerPlatformApp(app)).toThrow(/listModels: .*contradicts/);
    expect(op("getWebhook").spaceScope).toEqual({ kind: "resource", source: "row" });
  });

  it("refuses to register an app when a documented operation has no mounted route", () => {
    // Otherwise an unserved operation would be published as needing nothing.
    const bare = new Hono<AppEnv>();
    bare.get("/api/health", (c) => c.json({ ok: true }));
    expect(() => registerPlatformApp(bare)).toThrow(/no mounted route serves/);
    expect(() => registerPlatformApp(bare)).toThrow("createSpace (POST /api/spaces)");
    // A refused registration leaves the previous one answering.
    expect(getCatalog().operations.size).toBeGreaterThan(100);
  });

  it("reads the guard mounted on a real operation's route", () => {
    const runAgent = getCatalog().operations.get("runAgent");
    expect(runAgent).toBeDefined();
    expect(runAgent!.requirement.requirements).toContain("agents:run");
  });

  it("resolves the prefix-mounted Better Auth family too", () => {
    const signIn = getCatalog().operations.get("signInEmail");
    expect(signIn).toBeDefined();
    expect(signIn!.requirement.requirements).toEqual([]);
  });
});

describe("the lookup the catalog joins on", () => {
  it("answers undefined for a template no route serves", () => {
    const requirementFor = deriveRouteRequirements(getTestApp().routes);
    expect(requirementFor("POST", "/api/nothing-mounts-this/{id}")).toBeUndefined();
  });
});

type RouteEntry = { method: string; path: string; handler: unknown };

/** Entries read as serving that a later entry of the same registration follows. */
function terminalsBeforeTheEnd(routes: readonly RouteEntry[]): string[] {
  return routes.flatMap((route, i) => {
    const next = routes[i + 1];
    const sameRegistration = next?.method === route.method && next.path === route.path;
    return sameRegistration && servesOperation(route.handler)
      ? [`${route.method} ${route.path}`]
      : [];
  });
}

describe("the arity convention the lookup relies on", () => {
  // `servesOperation` trusts Hono's convention that middleware declares `next`;
  // a middleware written `(...args)` would read as serving and end the lookup.
  // In one registration only the last handler may be terminal.
  it("holds on every registration of the real route table", () => {
    const routes = getTestApp().routes;
    expect(terminalsBeforeTheEnd(routes)).toEqual([]);
    // The control: registrations with middleware in front exist to judge.
    const chained = routes.filter(
      (route, i) => routes[i + 1]?.method === route.method && routes[i + 1]?.path === route.path,
    );
    expect(chained.length).toBeGreaterThan(200);
  });

  it("catches a rest-args middleware in front of a handler", () => {
    const app = new Hono<AppEnv>();
    app.get(
      "/x",
      async (...args: [Context<AppEnv>, Next]) => {
        await args[1]();
      },
      (c) => c.text("ok"),
    );
    expect(terminalsBeforeTheEnd(app.routes)).toEqual(["GET /x"]);
  });

  // A standalone `use` has no handler after it for the check above to see: a
  // rest-args one reads as a terminal catch-all and hides every guard beneath.
  it("serves from no catch-all but the ones pinned here", () => {
    expect(terminalCatchAlls(getTestApp().routes)).toEqual(
      TERMINAL_CATCH_ALLS.map(({ route }) => route).sort(),
    );
  });

  it("flags a standalone rest-args `use` as a catch-all, and not a `(c, next)` one", () => {
    const app = new Hono<AppEnv>();
    app.use("/x/*", async (...args: [Context<AppEnv>, Next]) => {
      await args[1]();
    });
    app.use("/y/*", async (_c, next) => next());
    expect(terminalCatchAlls(app.routes)).toEqual(["ALL /x/*"]);
  });
});

/** Terminal entries answering every method or a whole subtree. */
function terminalCatchAlls(routes: readonly RouteEntry[]): string[] {
  const found = routes
    .filter(
      (route) =>
        servesOperation(route.handler) && (route.method === "ALL" || route.path.endsWith("*")),
    )
    .map((route) => `${route.method} ${route.path}`);
  return [...new Set(found)].sort();
}

const TERMINAL_CATCH_ALLS: ReadonlyArray<{ route: string; why: string }> = [
  { route: "GET /api/auth/*", why: "Better Auth's handler answers its whole family" },
  { route: "POST /api/auth/*", why: "Better Auth's handler answers its whole family" },
  { route: "ALL /api/mcp/o/:org", why: "405 `Allow: POST` for every verb the POST route leaves" },
  {
    route: "ALL /api/mcp/o/:org/s/:space",
    why: "405 `Allow: POST` for every verb the POST route leaves",
  },
  {
    route: "ALL /api/runs/:id/mcp",
    why: "405 `Allow: POST` for every verb the POST route leaves",
  },
  { route: "ALL /api/credential-proxy/proxy", why: "forwards the caller's method upstream" },
];

/** Without `methods`, every method at the path. */
type AllowlistEntry = { methods?: readonly string[]; path: string; why: string };

/** One entry per `[methods, path]`, all standing on the same authority. */
function rowDecided(
  why: string,
  routes: ReadonlyArray<readonly [readonly string[], string]>,
): AllowlistEntry[] {
  return routes.map(([methods, path]) => ({ methods, path, why }));
}

/**
 * `/api/` operations with no permission guard — an unguarded route, GET
 * included, is advertised to every caller — each with the authority that
 * stands in for a guard. A trailing `/*` matches beneath
 * the path, anything else is exact — a bare `x*` matches nothing and reads as
 * stale, since it would also admit `x-anything`. An entry that stops matching fails the suite.
 */
const NO_MOUNTED_GUARD: ReadonlyArray<AllowlistEntry> = [
  // ── The request's own credential is the authority — no RBAC grant to check.
  {
    path: "/api/auth/*",
    why: "each call authenticates by what it carries (password, grant, bootstrap or refresh token); cookie-session calls (get-session, CLI sessions) act on the caller's own sessions only",
  },
  {
    path: "/api/integrations/connect/*",
    why: "hosted connect portal — the signed start token, then the page cookie and its CSRF nonce",
  },
  {
    path: "/api/integrations/callback",
    why: "the provider's OAuth redirect — the PKCE `state` it echoes is the credential",
  },
  {
    path: "/api/integrations/callback/{tag}",
    why: "the per-authorization-server OAuth redirect (AFPS §7.3) — the echoed `state` is the credential, and its tag must match",
  },
  {
    path: "/api/integrations/callback/cimd/{tag}",
    why: "the OAuth redirect a client metadata document lists — the echoed `state` is the credential; its tag and iss must match",
  },
  {
    path: "/api/model-providers-oauth/pair/redeem",
    why: "the one-shot pairing token minted for `npx @appstrate/connect-helper`",
  },
  { path: "/api/runs/{id}/events", why: "runner ingestion — HMAC `verifyRunSignature`" },
  { path: "/api/runs/{id}/events/*", why: "runner ingestion — HMAC `verifyRunSignature`" },
  // NOT `/api/runs/{id}*`: `sink/extend` carries `agents:run`.
  { path: "/api/oauth/logout", why: "ends the session its own cookie names" },
  { path: "/api/uploads/_content", why: "HMAC upload sink — skips the auth pipeline outright" },
  // Only with `@appstrate/module-billing` loaded (Postgres tiers): see PRESENT_ONLY_WITH_EE.
  { path: "/api/billing/webhooks", why: "Stripe receiver, verified by `stripe-signature`" },

  // ── Self-scoped: the caller's own rows, with no RBAC resource to name.
  { path: "/api/me/*", why: "filtered by the caller's own identity, never by a grant" },
  // Two exact entries: `/api/profiles/batch` carries `members:read`.
  { path: "/api/profile", why: "the person's own account (`isUserPrincipal`)" },
  { path: "/api/profile/password", why: "the person's own account (`isUserPrincipal`)" },
  { path: "/api/notifications", why: "filtered by the caller's actor; another's is a 404" },
  { path: "/api/notifications/*", why: "filtered by the caller's actor; another's is a 404" },
  {
    methods: ["GET"],
    path: "/api/orgs/{orgId}/notifications",
    why: "filtered by the caller's actor, in each space the caller holds a role in",
  },
  {
    methods: ["GET"],
    path: "/api/orgs/{orgId}/notifications/unread-count",
    why: "filtered by the caller's actor, in each space the caller holds a role in",
  },
  {
    methods: ["GET"],
    path: "/api/orgs/{orgId}/notifications/{id}",
    why: "filtered by the caller's actor, in each space the caller holds a role in; another's is a 404",
  },
  { path: "/api/uploads", why: "mints an upload token into the caller's own space, nothing else" },
  { path: "/api/welcome/setup", why: "onboarding, on the person's own credential only" },
  // Exact: every other route under `/api/orgs/…` IS guarded.
  { path: "/api/orgs", why: "the caller's own orgs, listed or created outside any org context" },
  { path: "/api/orgs/{orgId}", why: "membership (`orgRole`) is the gate, and every role reads" },
  {
    methods: ["GET"],
    path: "/api/org-roles",
    why: "membership is the gate: the four roles' grants, the same for every caller",
  },
  { path: "/api/orgs/{orgId}/settings", why: "membership (`orgRole`) is the gate, every role" },
  {
    path: "/api/orgs/{orgId}/leave",
    why: "the person's own membership, dashboard session only (`orgRole`); last owner decided under lock",
  },

  // ── The row the handler loads decides, and refuses with the route's own error.
  // Method-precise: the other methods at these paths carry a mounted guard.
  ...rowDecided("the caller's own credential, then each space's own guards, read in the handler", [
    [["GET"], "/api/library"],
  ]),
  ...rowDecided("the run-read grant of each space the caller reaches, read in the handler", [
    [["GET"], "/api/orgs/{orgId}/runs"],
    [["GET"], "/api/orgs/{orgId}/runs/summary"],
    [["GET"], "/api/orgs/{orgId}/runs/{id}"],
  ]),
  ...rowDecided(
    "`schedules:read` in each space the caller reaches, and its run-read grant there for the counters, read in the handler",
    [
      [["GET"], "/api/orgs/{orgId}/schedules"],
      [["GET"], "/api/orgs/{orgId}/schedules/{id}"],
    ],
  ),
  ...rowDecided(
    "`files:read` in each space the caller reaches, and its run-read and `files:delete` grants there per row, read in the handler",
    [
      [["GET"], "/api/orgs/{orgId}/files"],
      [["GET"], "/api/orgs/{orgId}/files/{id}"],
    ],
  ),
  ...rowDecided(
    "`agents:read` or `agents:run` in each space the caller reaches, and its run-read grant there for the counters, read in the handler",
    [[["GET"], "/api/orgs/{orgId}/agents"]],
  ),
  ...rowDecided(
    "`persistence:read` in each space the caller reaches that reads the agent, and `persistence:delete` there for every actor's rows, read in the handler",
    [[["GET"], "/api/orgs/{orgId}/agents/{scope}/{name}/persistence"]],
  ),
  ...rowDecided("`integrations:configure` in each space the caller reaches, read in the handler", [
    [["GET"], "/api/orgs/{orgId}/integrations/calls"],
    [["GET"], "/api/orgs/{orgId}/integrations/{scope}/{name}/usage"],
  ]),
  ...rowDecided(
    "`integrations:configure` and `agents:read` in each space the caller reaches, read in the handler",
    [[["GET"], "/api/orgs/{orgId}/integrations/{scope}/{name}/unused-access"]],
  ),
  ...rowDecided("`<type>:read` in each space the caller reaches, read in the handler", [
    [["GET"], "/api/orgs/{orgId}/packages/skills"],
    [["GET"], "/api/orgs/{orgId}/packages/integrations"],
  ]),
  ...rowDecided(
    "`org-integrations:configure`, or `integrations:write` in the integration's home space (`mayDecideTools`), read in the handler",
    [[["GET"], "/api/org-integrations/{scope}/{name}/tool-policy"]],
  ),
  ...rowDecided("`gateSpacePackageWrite`: the per-type permission in the path's space", [
    [["POST"], "/api/spaces/{id}/packages"],
    [["PATCH", "DELETE"], "/api/spaces/{id}/packages/{scope}/{name}"],
  ]),
  ...rowDecided("SSE: `validateSSEAuth`, then which runs the caller may read", [
    [["GET"], "/api/realtime/runs"],
    [["GET"], "/api/realtime/runs/{id}"],
    [["GET"], "/api/realtime/agents/{packageId}/runs"],
  ]),
  ...rowDecided(
    "SSE: a run's transcript by `validateSSEAuth` and the run's read rule (`mayReadRun`); a conversation's by the dashboard session cookie alone and the `conversationAccess` hook",
    [[["GET"], "/api/realtime/transcript"]],
  ),
  ...rowDecided(
    "SSE: `validateChangeFeedAuth`, the dashboard session cookie alone; frames by org membership and audience",
    [[["GET"], "/api/realtime/changes"]],
  ),
  ...rowDecided(
    "SSE: the dashboard session cookie alone, a member of the org; each frame by the grant of its own space (`readableSpacesAcross`)",
    [[["GET"], "/api/orgs/{orgId}/realtime"]],
  ),
  ...rowDecided("`resolveFileAcrossSpaces`: `files:read` in the file's own space", [
    [["GET"], "/api/files/{id}"],
    [["GET"], "/api/files/{id}/content"],
  ]),
  ...rowDecided("`files:delete` OR the file's own creator", [
    [["DELETE"], "/api/files/{id}"],
    [["POST"], "/api/files/{id}/keep"],
  ]),
  ...rowDecided("`loadWebhookForAction`, judged in the webhook's space", [
    [["GET", "PATCH", "DELETE"], "/api/webhooks/{id}"],
    [["POST"], "/api/webhooks/{id}/test"],
    [["POST"], "/api/webhooks/{id}/rotate"],
    [["GET"], "/api/webhooks/{id}/deliveries"],
  ]),
  ...rowDecided(
    "write authority on the package's home; `credential-proxy:call-own` only when the draft declares auths",
    [[["POST"], "/api/integrations/{packageId}/discover"]],
  ),
  ...rowDecided("the package's home space", [
    [["GET", "PUT"], "/api/packages/{scope}/{name}/home"],
  ]),
  ...rowDecided("the type's read in a space where the package is readable (`GET …/home`'s rule)", [
    [["GET"], "/api/org-packages/{scope}/{name}/settings"],
    [["GET"], "/api/org-integrations/{scope}/{name}/pins/{agentPackageId}"],
    [["GET"], "/api/org-integrations/{scope}/{name}/default"],
  ]),
  ...rowDecided(
    "the type's read and `<type>:configure` (`integrations:configure` for the block) in each space the body names",
    [
      [["POST"], "/api/org-packages/{scope}/{name}/settings/reset"],
      [["POST"], "/api/org-integrations/{scope}/{name}/pins/{agentPackageId}/reset"],
      [["POST"], "/api/org-integrations/{scope}/{name}/default/reset"],
    ],
  ),
  ...rowDecided("`assertPackageShareAccess`: `<type>:share` in the package's home", [
    [["GET", "POST"], "/api/packages/{scope}/{name}/shares"],
    [["DELETE"], "/api/packages/{scope}/{name}/shares/{spaceId}"],
  ]),
  ...rowDecided(
    "`<type>:share` in the package's home, plus `callerMayOffer` (an owner or admin session) for an axis; a system package takes `callerMayOffer` alone",
    [[["PUT"], "/api/packages/{scope}/{name}/access"]],
  ),
  ...rowDecided(
    "`assertPackageContentRead`: `<type>:read` in a space where the package is placed; a draft asks its home",
    [
      [["GET"], "/api/packages/{scope}/{name}/files"],
      [["GET"], "/api/packages/{scope}/{name}/files/content"],
    ],
  ),
  ...rowDecided(
    "`assertPackageContentRead` and the org's copy restriction; a draft asks its home",
    [[["GET"], "/api/packages/{scope}/{name}/{version}/download"]],
  ),
  ...Object.values(PACKAGE_TYPE_ROUTE_SEGMENT).flatMap((segment) =>
    rowDecided(
      "`requirePackageContentRead`: the type's read in a space where the package is placed (an agent's detail at sight level)",
      [
        [["GET"], `/api/packages/${segment}/{scope}/{name}`],
        [["GET"], `/api/packages/${segment}/{scope}/{name}/versions`],
        [["GET"], `/api/packages/${segment}/{scope}/{name}/versions/info`],
        [["GET"], `/api/packages/${segment}/{scope}/{name}/versions/{version}`],
      ],
    ),
  ),
  ...Object.values(PACKAGE_TYPE_ROUTE_SEGMENT).flatMap((segment) =>
    rowDecided("`requirePackageInOrg()`: the type's write/delete permission in its home", [
      [["PATCH", "DELETE"], `/api/packages/${segment}/{scope}/{name}`],
      [["POST"], `/api/packages/${segment}/{scope}/{name}/versions`],
      [["DELETE"], `/api/packages/${segment}/{scope}/{name}/versions/{version}`],
      [["POST"], `/api/packages/${segment}/{scope}/{name}/versions/{version}/restore`],
    ]),
  ),

  // ── Platform-operator authority, outside org RBAC entirely.
  {
    path: "/api/admin/storage-deletion-jobs",
    why: "platform-operator surface (`requirePlatformAdmin`), not a row and not a grant",
  },
  {
    path: "/api/admin/storage-deletion-jobs/*",
    why: "platform-operator surface (`requirePlatformAdmin`), not a row and not a grant",
  },
];

/** Entries a deployment without `@appstrate/module-billing` cannot match. */
const PRESENT_ONLY_WITH_EE: ReadonlySet<string> = new Set(["/api/billing/webhooks"]);

function covers(
  list: ReadonlyArray<AllowlistEntry>,
  { method, pathTemplate }: { method: string; pathTemplate: string },
): boolean {
  return list.some(
    ({ methods, path }) =>
      (methods === undefined || methods.includes(method)) &&
      (path.endsWith("/*") ? pathTemplate.startsWith(path.slice(0, -1)) : pathTemplate === path),
  );
}

/** `/api/` operations naming no permission in either space. */
function unguardedOperations(): CatalogOperation[] {
  return [...getCatalog().operations.values()].filter(
    (operation) =>
      operation.pathTemplate.startsWith("/api/") &&
      operation.requirement.requirements.length === 0 &&
      operation.requirement.targetSpaceRequirements.length === 0,
  );
}

describe("every /api/ operation has a readable requirement", () => {
  it("names a permission or is allowlisted", () => {
    const offenders = unguardedOperations()
      .filter((operation) => !covers(NO_MOUNTED_GUARD, operation))
      .map((operation) => `${operation.operationId} (${key(operation)})`);
    expect(offenders).toEqual([]);
  });

  it("still has reads and writes to judge", () => {
    // Control for the loop above: a filter excluding everything would pass it.
    // Row-decided GETs are allowlisted by method, so they are not counted as judged.
    const judged = [...getCatalog().operations.values()].filter(
      (operation) =>
        operation.pathTemplate.startsWith("/api/") && !covers(NO_MOUNTED_GUARD, operation),
    );
    expect(judged.filter((operation) => operation.method === "GET").length).toBeGreaterThan(60);
    expect(judged.filter((operation) => operation.method !== "GET").length).toBeGreaterThan(80);
  });

  it("carries no allowlist entry that has stopped standing for anything", () => {
    // An entry matching nothing is a standing excuse for whatever mounts there next.
    // A method entry stands per method: each one must match an unguarded operation.
    const unguarded = unguardedOperations();
    const stale = NO_MOUNTED_GUARD.filter((entry) => !PRESENT_ONLY_WITH_EE.has(entry.path))
      .flatMap((entry) =>
        entry.methods === undefined
          ? [{ entry, label: entry.path }]
          : entry.methods.map((method) => ({
              entry: { ...entry, methods: [method] },
              label: `${method} ${entry.path}`,
            })),
      )
      .filter(({ entry }) => !unguarded.some((operation) => covers([entry], operation)))
      .map(({ label }) => label);
    expect(stale).toEqual([]);
  });

  it("allowlists a method, not the path: a guarded method there is still judged", () => {
    // `POST` on a space's packages is row-decided; `GET` on the same path is not.
    expect(op("listSpacePackages").requirement.targetSpaceRequirements).toEqual(["spaces:read"]);
    expect(covers(NO_MOUNTED_GUARD, op("listSpacePackages"))).toBe(false);
    expect(covers(NO_MOUNTED_GUARD, op("activatePackage"))).toBe(true);
  });
});

describe("requirement anchors", () => {
  it("reads a guard-only route as exactly its guard", () => {
    expect(op("createSpace").requirement).toEqual({
      requirements: ["spaces:write"],
      targetSpaceRequirements: [],
      ceilingRequirements: [],
    });
  });

  it("reads the ownership-authorized routes as ceiling requirements, never as grants", () => {
    // A session holder without the permission still acts on its own rows, so
    // these must not filter; only a delegated credential's scopes are asked.
    const expected = {
      listMyConnections: req(["integrations:read"]),
      deleteMyConnection: req(["integrations:disconnect"]),
      getMyConnectionHandoff: req(["integrations:disconnect"]),
      listMyIntegrationPins: req(["integrations:read"]),
      upsertMyIntegrationPin: req(["integrations:connect"]),
      deleteMyIntegrationPin: req(["integrations:connect"]),
      listNotifications: req(["runs:read|runs:read-all"]),
      getUnreadNotificationCount: req(["runs:read|runs:read-all"]),
      markNotificationReadById: req(["runs:read|runs:read-all"]),
      markAllNotificationsRead: req(["runs:read|runs:read-all"]),
      createUpload: req(["agents:run"]),
      getFile: req(["files:read"]),
      getFileContent: req(["files:read"]),
    };
    const ceilings = Object.fromEntries(
      Object.keys(expected).map((operationId) => {
        const { requirements, targetSpaceRequirements, ceilingRequirements } =
          op(operationId).requirement;
        return [operationId, { requirements, targetSpaceRequirements, ceilingRequirements }];
      }),
    );
    expect(ceilings).toEqual(expected);
    const deleteMine = op("deleteMyConnection").requirement;
    // A session: ownership decides. A delegated credential: its scopes must hold the ceiling.
    expect(isGranted(deleteMine, new Set())).toBe(true);
    expect(isGranted(deleteMine, new Set(), new Set())).toBe(false);
    expect(isGranted(deleteMine, new Set(), new Set(["integrations:disconnect"]))).toBe(true);

    function req(ceilingRequirements: string[]) {
      return { requirements: [], targetSpaceRequirements: [], ceilingRequirements };
    }
  });

  it("reads the OpenRouter catalogue proxy as a `models:read` grant, like the model list", () => {
    expect(op("searchOpenRouterModels").requirement.requirements).toEqual(["models:read"]);
  });

  it("reads `listSpaceMembers` as a requirement of the space the PATH names", () => {
    // `requireSpaceFromParam` re-scopes before the guard, so it is asked THERE;
    // as a caller-space requirement it would hide the operation from an org-wide
    // client calling from any other space.
    const requirement = op("listSpaceMembers").requirement;
    expect(requirement.requirements).toEqual([]);
    expect(requirement.targetSpaceRequirements).toContain("space-members:read");

    // The control: without a re-scope in front, a guard stays caller-space.
    expect(op("listApiKeys").requirement).toMatchObject({
      requirements: ["api-keys:read"],
      targetSpaceRequirements: [],
    });
  });

  it("reads the OIDC per-space auth configuration as a requirement of the path's space", () => {
    // The OIDC router enters the `:id` space before `space-settings:write` runs.
    const misread = [
      "getSpaceSocialProvider",
      "getSpaceSmtpConfig",
      "upsertSpaceSmtpConfig",
    ].filter((operationId) => {
      const requirement = op(operationId).requirement;
      return (
        requirement.requirements.length > 0 ||
        !requirement.targetSpaceRequirements.includes("space-settings:write")
      );
    });
    expect(misread).toEqual([]);
  });
});

/** A path naming its space right after `/api/spaces/`: `/api/spaces/{id}/…`. */
const PATH_SPACE = /^\/api\/spaces\/\{(id|spaceId)\}\//;

describe("a route addressing a space by path enforces space permissions there", () => {
  function pathSpaceOperations(): CatalogOperation[] {
    return [...getCatalog().operations.values()].filter((operation) =>
      PATH_SPACE.test(operation.pathTemplate),
    );
  }

  it("reports no space-level permission as a caller-space requirement", () => {
    // A hit means the middleware entering the path's space is not `markSpaceRescope`d.
    const spaceLevel = knownSpaceLevelPermissions();
    const offenders = pathSpaceOperations().flatMap((operation) =>
      operation.requirement.requirements
        .filter((entry) => entry.split("|").some((alternative) => spaceLevel.has(alternative)))
        .map((entry) => `${operation.operationId} (${key(operation)}): ${entry}`),
    );
    expect(offenders).toEqual([]);
  });

  it("still has path-space operations to judge", () => {
    // Control for the loop above: a pattern matching nothing would pass it.
    expect(pathSpaceOperations().length).toBeGreaterThanOrEqual(20);
  });
});

/** Each predicate must answer what its operation's guards answer, over every
 *  role a member can hold plus edge sets the presets never produce. */
describe("hand-written predicates agree with the guards they stand for", () => {
  /** Org role ∪ space preset: the effective sets a session actually carries. */
  const roleSets = ORG_ROLES.flatMap((role) =>
    SPACE_ROLE_PRESETS.map((preset): [string, ReadonlySet<string>] => [
      `${role}+${preset}`,
      new Set<string>([...orgPermissions(role), ...presetPermissions(preset)]),
    ]),
  );
  const edgeSets: Array<[string, ReadonlySet<string>]> = [
    ["empty", new Set()],
    ["runs:read-all only", new Set(["runs:read-all"])],
    ["agents:run without run read", new Set(["agents:run"])],
    ["agents:write without agents:run", new Set(["agents:write", "runs:read"])],
    ["compose without run read", new Set(["agents:write", "agents:run"])],
    ["authoring over MCP, no run", new Set(["mcp:read", "mcp:invoke", "agents:write"])],
    ["authoring without mcp:invoke", new Set(["mcp:read", "agents:write", "agents:run"])],
    [
      "compose over MCP on read-all",
      new Set(["mcp:read", "mcp:invoke", "agents:write", "agents:run", "runs:read-all"]),
    ],
    ["skills over MCP", new Set(["mcp:read", "mcp:invoke", "skills:read"])],
    ["skills:read without mcp:invoke", new Set(["mcp:read", "skills:read"])],
    ["skills:read without the transport", new Set(["skills:read", "mcp:invoke"])],
  ];
  const sets = [...roleSets, ...edgeSets];

  const granted = (operationId: string, set: ReadonlySet<string>) =>
    isGranted(op(operationId).requirement, set);
  // The MCP endpoint is not a catalog operation (the catalog leaves its own
  // transport out), so its guard is read off the mounted route table.
  const mcpEndpoint = deriveRouteRequirements(getTestApp().routes)("POST", "/api/mcp/o/{org}");
  const transport = (set: ReadonlySet<string>) =>
    mcpEndpoint !== undefined && isGranted(mcpEndpoint, set);
  const invokes = (set: ReadonlySet<string>) => transport(set) && set.has("mcp:invoke");

  it("reads the MCP endpoint's guard from its mounted route", () => {
    expect(mcpEndpoint?.requirements).toContain("mcp:read");
  });

  /** Predicate ↔ guard pairs; `guards` is the conjunction the predicate claims. */
  const pairs: Array<{
    name: string;
    predicate: (set: ReadonlySet<string>) => boolean;
    guards: (set: ReadonlySet<string>) => boolean;
  }> = [
    {
      name: "canReadRuns ↔ getRun",
      predicate: (set) => canReadRuns((p) => set.has(p)),
      guards: (set) => granted("getRun", set),
    },
    {
      // A launch nobody can poll is not a run the caller can use.
      name: "canRunAgents ↔ runAgent ∧ getRun",
      predicate: (set) => canRunAgents((p) => set.has(p)),
      guards: (set) => granted("runAgent", set) && granted("getRun", set),
    },
    {
      // `runInline` carries no run-read guard: the chat's "compose" level gets
      // that half from `canRunAgents`, pinned above and below.
      name: "canComposeInline ↔ runInline",
      predicate: (set) => canComposeInline((p) => set.has(p)),
      guards: (set) => granted("runInline", set),
    },
    {
      name: "turnCapabilities.authors ↔ invokes ∧ createAgent",
      predicate: (set) => turnCapabilities((p) => set.has(p), []).authors,
      guards: (set) => invokes(set) && granted("createAgent", set),
    },
    {
      name: "turnCapabilities.connectsIntegrations ↔ invokes ∧ initiateIntegrationConnect",
      predicate: (set) => turnCapabilities((p) => set.has(p), []).connectsIntegrations,
      guards: (set) => invokes(set) && granted("initiateIntegrationConnect", set),
    },
    {
      name: "turnCapabilities.transport ↔ the MCP endpoint's guard",
      predicate: (set) => turnCapabilities((p) => set.has(p), []).transport,
      guards: transport,
    },
    {
      // `resources/read` on `skill://` is served on every connection, so the transport is the
      // only MCP half; a skill the space does not enforce is served on
      // `getSkill`'s guard, and `listSkills` names the rest.
      name: "turnCapabilities.readsSkills ↔ mcp:read ∧ getSkill ∧ listSkills",
      predicate: (set) => turnCapabilities((p) => set.has(p), []).readsSkills,
      guards: (set) => transport(set) && granted("getSkill", set) && granted("listSkills", set),
    },
    {
      name: "turnCapabilities reaches read ↔ invokes ∧ getRun",
      predicate: (set) => reaches(turnCapabilities((p) => set.has(p), []).runLevel, "read"),
      guards: (set) => invokes(set) && granted("getRun", set),
    },
    {
      name: "turnCapabilities reaches run ↔ invokes ∧ runAgent ∧ getRun",
      predicate: (set) => reaches(turnCapabilities((p) => set.has(p), []).runLevel, "run"),
      guards: (set) => invokes(set) && granted("runAgent", set) && granted("getRun", set),
    },
    {
      name: "turnCapabilities reaches compose ↔ invokes ∧ runAgent ∧ getRun ∧ runInline",
      predicate: (set) => reaches(turnCapabilities((p) => set.has(p), []).runLevel, "compose"),
      guards: (set) =>
        invokes(set) &&
        granted("runAgent", set) &&
        granted("getRun", set) &&
        granted("runInline", set),
    },
  ];

  for (const { name, predicate, guards } of pairs) {
    it(name, () => {
      const disagreements = sets
        .filter(([, set]) => predicate(set) !== guards(set))
        .map(([label]) => label);
      expect(disagreements).toEqual([]);

      // The control: the pair was judged on both answers, not on a constant.
      const verdicts = new Set(sets.map(([, set]) => predicate(set)));
      expect(verdicts).toEqual(new Set([true, false]));
    });
  }

  it("names the same acts per space in the chat's context block and in get_me", () => {
    // The chat derives a space's acts from the turn's grants there; the MCP server from the
    // routes' guards (`deriveMcpSurface`). Both open and closed direct access are judged. Only a
    // space the transport admits is listed on either side (`listReachableSpaces`, the chat's
    // acting set), so a set without it is no space of either.
    const disagreements: string[] = [];
    const seen = new Set<string>();
    for (const [label, set] of sets.filter(([, set]) => transport(set))) {
      for (const credentialProxyOpen of [true, false]) {
        const chat = spaceActsInTurn((p) => set.has(p), {
          permissions: [...set],
          credentialProxyOpen,
        });
        const mcp = mcpSpaceActs(
          deriveMcpSurface(set, undefined, { type: "user", id: "user_1" }, true, {
            credentialProxyOpen,
          }),
        );
        if (chat.join() !== mcp.join()) {
          disagreements.push(
            `${label} (proxy ${credentialProxyOpen ? "open" : "closed"}): chat [${chat}] vs mcp [${mcp}]`,
          );
        }
        for (const act of mcp) seen.add(act);
      }
    }
    expect(disagreements).toEqual([]);
    // The control: every act was granted somewhere, so the comparison is not of empty lists.
    expect([...seen].sort()).toEqual([
      "call_integration_tools",
      "create_packages",
      "inline_runs",
      "invoke_operations",
      "run_agents",
    ]);
  });

  it("keeps the raw grants the web chip hardcodes equal to the operations' guards", () => {
    // `apps/web/src/modules/chat/chat-access.ts` cannot be imported here; it
    // holds these strings for its `browseFiles`, `connectIntegrations` and
    // `schedule` rows. A guard change fails here — update that file with it.
    const chip = [
      { operationId: "listFiles", grant: "files:read" },
      { operationId: "initiateIntegrationConnect", grant: "integrations:connect" },
      { operationId: "createSchedule", grant: "schedules:write" },
    ];
    for (const { operationId, grant } of chip) {
      const requirement = op(operationId).requirement;
      expect({ operationId, requirements: requirement.requirements }).toEqual({
        operationId,
        requirements: [grant],
      });
      expect(requirement.targetSpaceRequirements).toEqual([]);
    }
  });
});

describe("a person's assistant in the catalog", () => {
  it("keeps its page and the chat out", () => {
    const paths = [...getCatalog().operations.values()].map(({ pathTemplate }) => pathTemplate);
    expect(paths.length).toBeGreaterThan(100);
    expect(paths.filter((path) => /\{orgId\}\/(chat|assistant)(\/|$)/.test(path))).toEqual([]);
  });
});

describe("connection requests in the catalog", () => {
  it("keeps the person's writes out and every other operation of the route in", () => {
    const ids = [...getCatalog().operations.values()].map(key);
    expect(ids).not.toContain("POST /api/connection-requests");
    expect(ids).not.toContain("DELETE /api/connection-requests/{id}");
    expect(ids).toEqual(
      expect.arrayContaining([
        "GET /api/connection-requests",
        "GET /api/connection-requests/received",
        "GET /api/connection-requests/recipients",
        "POST /api/connection-requests/{id}/decline",
      ]),
    );
  });
});
