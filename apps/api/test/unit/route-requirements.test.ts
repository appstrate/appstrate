// SPDX-License-Identifier: Apache-2.0

/**
 * Unit contract for `lib/route-requirements.ts`.
 *
 * The table answers the question Hono's matcher answers, not the question a
 * lookup keyed on exact paths would: `app.on(["POST"], "/api/auth/*")` serves
 * a dozen operations from one entry, `router.all("/proxy")` serves five
 * methods from one, and a prefix guard gates everything beneath it. An
 * operation the reader cannot find resolves to `undefined` — the caller, not
 * this table, turns that into a failure — so each of those shapes is pinned
 * here, against real guards on real Hono apps.
 */

import { describe, it, expect } from "bun:test";
import { Hono, type Context, type Next } from "hono";
import { mount } from "hono/mount";
import { PERMISSION_REQUIREMENT_MARKER, withAuthorizedRow } from "@appstrate/core/permissions";
import {
  deriveRouteRequirements,
  isGranted,
  markFallback,
  type RouteRequirement,
  type RouteRequirementLookup,
} from "../../src/lib/route-requirements.ts";
import { onDispatchTarget } from "../../src/lib/internal-dispatch.ts";
import { forbidden } from "../../src/lib/errors.ts";
import { readHandlerMarker } from "../../src/middleware/handler-marker.ts";
import { requirePackageInOrg } from "../../src/middleware/guards.ts";
import {
  markSpaceRescope,
  requireAnyCeiling,
  requireAnyPermission,
  requireCeiling,
  requirePermission,
} from "../../src/middleware/require-permission.ts";
import { errorHandler } from "../../src/middleware/error-handler.ts";
import type { AppEnv } from "../../src/types/index.ts";

const ok = () => new Response("ok");

/** A catch-all fallback, fresh each call: the marker is stamped on the function itself. */
const fallback = () => markFallback(() => new Response("fallback"));

/** A space re-scope, mounted the way `routes/spaces.ts` mounts one. */
const rescope = () => markSpaceRescope("id", async (_c: Context<AppEnv>, next: Next) => next());

/**
 * A root app with `sub` mounted under `/api`, the way every router in
 * `index.ts` is mounted. `sub` installs its own `onError()` on purpose: hono's
 * `route()` then re-wraps every handler it copies, which is the wrapping
 * `handler-marker.ts` unwraps through. A flat app would never exercise it.
 */
function mounted(
  build: (sub: Hono<AppEnv>) => void,
  buildRoot?: (app: Hono<AppEnv>) => void,
): Hono<AppEnv> {
  const sub = new Hono<AppEnv>();
  sub.onError(errorHandler);
  build(sub);
  const app = new Hono<AppEnv>();
  buildRoot?.(app);
  app.route("/api", sub);
  return app;
}

function tableOf(
  build: (sub: Hono<AppEnv>) => void,
  buildRoot?: (app: Hono<AppEnv>) => void,
): RouteRequirementLookup {
  return deriveRouteRequirements(mounted(build, buildRoot).routes);
}

/** For the mounts that only exist at the root: `app.on([...], "/x/*")`, `app.use`. */
function rootTableOf(build: (app: Hono<AppEnv>) => void): RouteRequirementLookup {
  const app = new Hono<AppEnv>();
  build(app);
  return deriveRouteRequirements(app.routes);
}

/** The requirement for `METHOD template`, or a failure naming it. */
function served(table: RouteRequirementLookup, method: string, template: string): RouteRequirement {
  const derived = table(method, template);
  if (!derived) throw new Error(`no route serves \`${method} ${template}\``);
  return derived;
}

describe("param spelling", () => {
  it("finds a route whose param carries an inline regex constraint", () => {
    const requirement = served(
      tableOf((sub) => sub.get("/things/:id{[0-9]+}", requirePermission("agents", "read"), ok)),
      "GET",
      "/api/things/{id}",
    );
    expect(requirement.requirements).toEqual(["agents:read"]);
  });

  it("finds one whose constraint itself contains a slash", () => {
    // `routes/integrations.ts` really mounts this: a package id is
    // `@scope/name`, so its constraint spans a path separator.
    const requirement = served(
      tableOf((sub) =>
        sub.patch(
          "/integrations/:packageId{@[^/]+/[^/]+}/settings",
          requirePermission("integrations", "write"),
          ok,
        ),
      ),
      "PATCH",
      "/api/integrations/{packageId}/settings",
    );
    expect(requirement.requirements).toEqual(["integrations:write"]);
  });
});

describe("lookup — exact mounts", () => {
  it("matches on the MERGED path, in the catalog's param spelling", () => {
    const requirement = served(
      tableOf((sub) =>
        sub.post("/agents/:scope/:name/run", requirePermission("agents", "run"), ok),
      ),
      "POST",
      "/api/agents/{scope}/{name}/run",
    );
    expect(requirement.requirements).toEqual(["agents:run"]);
    expect(requirement.targetSpaceRequirements).toEqual([]);
  });

  it("records two guards on one route as two entries, in mount order", () => {
    const requirement = served(
      tableOf((sub) =>
        sub.post(
          "/runs/inline",
          requirePermission("agents", "write"),
          requirePermission("agents", "run"),
          ok,
        ),
      ),
      "POST",
      "/api/runs/inline",
    );
    expect(requirement.requirements).toEqual(["agents:write", "agents:run"]);
  });

  it("keeps a disjunction as ONE entry", () => {
    // Two entries would mean "both", the opposite of what the guard enforces.
    const requirement = served(
      tableOf((sub) => sub.get("/runs", requireAnyPermission(["runs:read", "runs:read-all"]), ok)),
      "GET",
      "/api/runs",
    );
    expect(requirement.requirements).toEqual(["runs:read|runs:read-all"]);
  });

  it("reads a guard stamping no requirement string as naming none", () => {
    // `requirePackageInOrg` asks the package's HOME space from inside, so no
    // string describes it; the route's own refusal is what the caller sees.
    const requirement = served(
      tableOf((sub) => sub.delete("/packages/:scope/:name", requirePackageInOrg("delete"), ok)),
      "DELETE",
      "/api/packages/{scope}/{name}",
    );
    expect(requirement).toEqual({
      requirements: [],
      targetSpaceRequirements: [],
      ceilingRequirements: [],
    });
  });

  it("serves an unguarded route with no requirement, rather than not at all", () => {
    // "No guard" is an answer; `undefined` would read as "route went missing".
    const requirement = served(
      tableOf((sub) => sub.post("/welcome/setup", async (_c, next) => next(), ok)),
      "POST",
      "/api/welcome/setup",
    );
    expect(requirement.requirements).toEqual([]);
    expect(requirement.targetSpaceRequirements).toEqual([]);
  });

  it("serves every method from one `router.all`, carrying its guard", () => {
    const table = tableOf((sub) =>
      sub.all("/credential-proxy/proxy", requirePermission("credential-proxy", "call-own"), ok),
    );
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(served(table, method, "/api/credential-proxy/proxy").requirements).toEqual([
        "credential-proxy:call-own",
      ]);
    }
  });
});

describe("lookup — prefix mounts", () => {
  it("serves everything under a wildcard mounted with a concrete method", () => {
    // The Better Auth family: one mount answers ~12 documented operations, and
    // "served, requires nothing" is not the same answer as "no such route".
    const requirement = served(
      rootTableOf((app) => app.on(["POST", "GET"], "/api/auth/*", ok)),
      "POST",
      "/api/auth/sign-in/email",
    );
    expect(requirement.requirements).toEqual([]);
  });

  it("folds a prefix guard into the requirement of an exact route beneath it", () => {
    const requirement = served(
      rootTableOf((app) => {
        app.use("/api/*", requirePermission("agents", "read"));
        app.post("/api/kept", requirePermission("agents", "write"), ok);
      }),
      "POST",
      "/api/kept",
    );
    expect(requirement.requirements).toEqual(["agents:read", "agents:write"]);
  });

  it("folds a prefix guard onto the prefix's own template", () => {
    // Hono runs `app.use("/api/x/*")` for `/api/x` itself, so a guard mounted
    // that way gates the collection route too.
    const requirement = served(
      tableOf(
        (sub) => sub.get("/x", ok),
        (app) => app.use("/api/x/*", requirePermission("spaces", "read")),
      ),
      "GET",
      "/api/x",
    );
    expect(requirement.requirements).toEqual(["spaces:read"]);
  });

  it("names one guard once, however many entries reach it", () => {
    // The same instance mounted on a prefix AND on the route beneath is one
    // check at runtime; listing it twice would read as a stricter requirement.
    const guard = requirePermission("agents", "read");
    const requirement = served(
      rootTableOf((app) => {
        app.use("/api/*", guard);
        app.post("/api/kept", guard, ok);
      }),
      "POST",
      "/api/kept",
    );
    expect(requirement.requirements).toEqual(["agents:read"]);
  });

  it("does not serve a template covered only by `app.use` middleware", () => {
    // Treating `use` as a route would invent an operation for every spellable path.
    const table = rootTableOf((app) => app.use("/api/*", requirePermission("agents", "read")));
    expect(table("POST", "/api/anything")).toBeUndefined();
  });

  it("decorates but does not serve, for an `ALL /*` mount", () => {
    const table = tableOf((sub) => {
      sub.use("/*", requirePermission("agents", "read"));
      sub.get("/kept", ok);
    });
    expect(served(table, "GET", "/api/kept").requirements).toEqual(["agents:read"]);
    expect(table("GET", "/api/never-mounted")).toBeUndefined();
  });

  it("does not serve a template no entry covers", () => {
    const table = tableOf((sub) => sub.get("/kept", ok));
    expect(table("GET", "/api/elsewhere")).toBeUndefined();
    expect(table("DELETE", "/api/kept")).toBeUndefined();
  });

  it("keeps a guard mounted as `ALL /*`, the SPA catch-all's path", () => {
    // `app.use("/*", …)` and the SPA fallback share a path and nothing else:
    // discarding both would drop a guard covering the whole app.
    const table = rootTableOf((app) => {
      app.use("/*", requirePermission("agents", "read"));
      app.post("/api/kept", ok);
    });
    expect(served(table, "POST", "/api/kept").requirements).toEqual(["agents:read"]);
    // Still decoration: it makes nothing exist on its own.
    expect(table("GET", "/api/never-mounted")).toBeUndefined();
  });

  it("never serves anything from the root catch-alls", () => {
    // `index.ts` mounts the `ALL /api/*` 404 and the SPA `GET /*` shell as
    // marked fallbacks. Reading either as a route would answer every template
    // ever spelled, publishing a ghost operation as real and unguarded.
    const table = rootTableOf((app) => {
      app.on(["POST", "GET"], "/api/auth/*", ok);
      app.all("/api/*", fallback());
      app.get("/*", fallback());
    });
    expect(table("GET", "/api/ghost")).toBeUndefined();
    expect(table("POST", "/api/ghost")).toBeUndefined();
    expect(table("GET", "/ghost")).toBeUndefined();
    // The control: a real prefix mount beneath the same catch-all still serves.
    expect(served(table, "POST", "/api/auth/sign-in/email").requirements).toEqual([]);
  });
});

describe("lookup — a terminal handler serves, middleware never does", () => {
  // Hono's route table spells `use("/x", mw)` and `all("/x", handler)` the same
  // (`ALL /x`); only the handler tells them apart. Each case was checked
  // against Hono itself: 404 exactly where the table answers `undefined`.
  it("serves no other method from an exact-path `use`", () => {
    const table = rootTableOf((app) => {
      app.use("/api/things/:id", requirePermission("agents", "read"));
      app.get("/api/things/:id", ok);
    });
    expect(served(table, "GET", "/api/things/{id}").requirements).toEqual(["agents:read"]);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(table(method, "/api/things/{id}")).toBeUndefined();
    }
  });

  it("serves the whole subtree of an `all` prefix mount with a terminal handler", () => {
    // A proxy: one mount answers every method beneath it, bare prefix included.
    const table = rootTableOf((app) => app.all("/api/proxy/*", ok));
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
      expect(served(table, method, "/api/proxy/{path}").requirements).toEqual([]);
    }
    expect(served(table, "GET", "/api/proxy").requirements).toEqual([]);
  });

  it("serves from an unmarked catch-all — the marker, not the path, excludes a fallback", () => {
    const unmarked = rootTableOf((app) => app.all("/api/*", ok));
    expect(served(unmarked, "POST", "/api/ghost").requirements).toEqual([]);
    const marked = rootTableOf((app) => app.get("/api/*", fallback()));
    expect(marked("GET", "/api/ghost")).toBeUndefined();
  });

  it("stops at the first terminal handler — nothing matching after it is reported", async () => {
    // Hono answers with the first terminal handler; a guard mounted after it
    // never runs, so reporting it would hide a reachable operation.
    const app = new Hono<AppEnv>();
    app.get("/api/things/:id", ok);
    app.use("/api/things/*", requireAnyPermission(["agents:write"]));
    const requirement = served(deriveRouteRequirements(app.routes), "GET", "/api/things/{id}");
    expect(requirement.requirements).toEqual([]);
    // The control: Hono answers without running the late guard.
    expect((await app.request("/api/things/1")).status).toBe(200);
  });

  it("walks past a constrained route that serves only some values of a `{param}`", async () => {
    // `{name}` also names `abc`, which the regex refuses: Hono answers it from
    // the guarded route below, so the walk must reach that guard.
    const app = new Hono<AppEnv>();
    app.onError(errorHandler);
    app.get("/api/things/:id{[0-9]+}", ok);
    app.get("/api/things/:name", requirePermission("agents", "write"), ok);
    const table = deriveRouteRequirements(app.routes);
    expect(served(table, "GET", "/api/things/{name}").requirements).toEqual(["agents:write"]);
    // A literal the constraint accepts is served in full before the guard.
    expect(served(table, "GET", "/api/things/42").requirements).toEqual([]);
    // The control: Hono agrees on both.
    expect((await app.request("/api/things/abc")).status).toBe(403);
    expect((await app.request("/api/things/42")).status).toBe(200);
  });

  it("does not serve a sub-app attached with `mount()`: its handler declares `next`", async () => {
    const external = (request: Request) => new Response(new URL(request.url).pathname);
    const app = new Hono<AppEnv>();
    app.all("/api/ext/*", mount(external));
    expect(deriveRouteRequirements(app.routes)("GET", "/api/ext/{path}")).toBeUndefined();
    // Hono does answer it: the table refuses on purpose, so boot names the gap.
    expect((await app.request("/api/ext/a")).status).toBe(200);
    // The spelling that counts: a route handler forwarding the raw request.
    const routed = rootTableOf((root) => root.all("/api/ext/*", (c) => external(c.req.raw)));
    expect(served(routed, "GET", "/api/ext/{path}").requirements).toEqual([]);
  });

  it("classifies through the wrapper `app.route()` adds for a sub-app's `onError`", () => {
    const app = mounted((sub) => {
      sub.use("/things/:id", requirePermission("agents", "read"));
      sub.get("/things/:id", ok);
      sub.all("/proxy/*", ok);
    });
    const table = deriveRouteRequirements(app.routes);
    expect(served(table, "GET", "/api/things/{id}").requirements).toEqual(["agents:read"]);
    expect(table("PUT", "/api/things/{id}")).toBeUndefined();
    expect(served(table, "DELETE", "/api/proxy/{path}").requirements).toEqual([]);
    // Fixture check: every handler copied here is a `(c, next)` wrapper, so
    // an arity read on the wrapper would take the proxy for middleware.
    const proxy = app.routes.find((route) => route.path === "/api/proxy/*")!;
    expect(proxy.handler.length).toBe(2);
  });
});

describe("lookup — segment by segment, as Hono matches", () => {
  // Each case below was checked against Hono itself: the guard answers 403 on
  // a concrete request exactly where the table reports it.
  const table = tableOf((sub) => {
    sub.use("/spaces/:id/*", requirePermission("spaces", "read"));
    sub.get("/spaces/:id/members", ok);
    sub.get("/spaces/current/members", ok);
    sub.get("/spaces/:id", ok);
  });

  it("matches a mount param whatever the template names it", () => {
    expect(served(table, "GET", "/api/spaces/{id}/members").requirements).toEqual(["spaces:read"]);
  });

  it("covers a literal template segment with a mount param", () => {
    expect(served(table, "GET", "/api/spaces/current/members").requirements).toEqual([
      "spaces:read",
    ]);
  });

  it("covers the bare prefix of a param wildcard, and serves it from a param route", () => {
    expect(served(table, "GET", "/api/spaces/{id}").requirements).toEqual(["spaces:read"]);
    expect(served(table, "GET", "/api/spaces/x").requirements).toEqual(["spaces:read"]);
  });

  it("never covers a `{param}` template with a mount literal", () => {
    // The guard runs for `current` only; `{id}` also names every value it
    // skips, so attributing it would filter operations it never gates.
    const literalMount = tableOf((sub) => {
      sub.use("/spaces/current/*", requirePermission("spaces", "write"));
      sub.get("/spaces/:id/members", ok);
    });
    expect(served(literalMount, "GET", "/api/spaces/{id}/members").requirements).toEqual([]);
  });

  it("tests a constrained mount param against a literal, and covers a template param", () => {
    const constrained = tableOf((sub) => {
      sub.use("/things/:thingId{[0-9]+}/*", requirePermission("agents", "read"));
      sub.get("/things/42/logs", ok);
      sub.get("/things/latest/logs", ok);
      sub.get("/things/:id/logs", ok);
    });
    expect(served(constrained, "GET", "/api/things/42/logs").requirements).toEqual(["agents:read"]);
    expect(served(constrained, "GET", "/api/things/latest/logs").requirements).toEqual([]);
    expect(served(constrained, "GET", "/api/things/{id}/logs").requirements).toEqual([
      "agents:read",
    ]);
  });
});

describe("lookup — space re-scope", () => {
  /**
   * `routes/spaces.ts` resolves the space named in the PATH and re-applies the
   * caller's permissions in it, so the guards mounted after that are asked of
   * the target space — not of the space a reader holding the caller's own set
   * is talking about.
   */
  const table = rootTableOf((app) => {
    app.use("/api/x/:id/*", rescope());
    app.get("/api/x/:id/members", requirePermission("members", "read"), ok);
  });
  const requirement = served(table, "GET", "/api/x/{id}/members");

  it("attributes a guard mounted after the re-scope to the target space", () => {
    expect(requirement.targetSpaceRequirements).toEqual(["members:read"]);
    expect(requirement.requirements).toEqual([]);
  });

  it("keeps a guard mounted BEFORE the re-scope in the caller's own space", () => {
    const early = served(
      rootTableOf((app) => {
        app.use("/api/x/*", requirePermission("spaces", "read"));
        app.use("/api/x/:id/*", rescope());
        app.get("/api/x/:id/members", requirePermission("members", "read"), ok);
      }),
      "GET",
      "/api/x/{id}/members",
    );
    expect(early.requirements).toEqual(["spaces:read"]);
    expect(early.targetSpaceRequirements).toEqual(["members:read"]);
  });
});

describe("authorized row handler", () => {
  it("loads once, authorizes, and awaits the target check before handing the row to an action", async () => {
    const events: string[] = [];
    const row = { spaceId: "spc_a" };
    const app = mounted((sub) =>
      sub.post(
        "/items/:id",
        withAuthorizedRow(
          async (c: Context<AppEnv>) => {
            events.push("load");
            if (c.req.param("id") === "denied") throw forbidden("row denied");
            c.set("permissions", new Set(["webhooks:write"]));
            return row;
          },
          (c, authorized) => {
            expect(authorized).toBe(row);
            events.push("write");
            return c.json({ ok: true });
          },
        ),
      ),
    );
    const request = async (id: string, accept: boolean) => {
      const req = new Request(`http://localhost/api/items/${id}`, { method: "POST" });
      onDispatchTarget(req, async (spaceId, permissions) => {
        expect(spaceId).toBe(row.spaceId);
        expect(permissions?.has("webhooks:write")).toBe(true);
        await Promise.resolve();
        events.push("check");
        if (!accept) throw forbidden("target refused");
      });
      return app.fetch(req);
    };
    expect((await request("denied", true)).status).toBe(403);
    expect(events.splice(0)).toEqual(["load"]);
    expect((await request("item", false)).status).toBe(403);
    expect(events.splice(0)).toEqual(["load", "check"]);
    expect((await request("item", true)).status).toBe(200);
    expect(events).toEqual(["load", "check", "write"]);
  });
});

describe("lookup — credential ceiling guards", () => {
  /**
   * `requireCeiling` caps an ownership-authorized act by the credential's
   * scopes. It is no role grant, so it must never land among the requirements
   * a caller's `permissions` are filtered against.
   */
  it("records a ceiling guard apart from the requirements", () => {
    const requirement = served(
      tableOf((sub) =>
        sub.delete("/me/things/:id", requireCeiling("integrations", "disconnect"), ok),
      ),
      "DELETE",
      "/api/me/things/{id}",
    );
    expect(requirement).toEqual({
      requirements: [],
      targetSpaceRequirements: [],
      ceilingRequirements: ["integrations:disconnect"],
    });
  });

  it("keeps a permission guard and a ceiling guard on one route in their own fields", () => {
    const requirement = served(
      tableOf((sub) =>
        sub.put(
          "/me/pins",
          requireCeiling("integrations", "connect"),
          requirePermission("agents", "read"),
          ok,
        ),
      ),
      "PUT",
      "/api/me/pins",
    );
    expect(requirement.requirements).toEqual(["agents:read"]);
    expect(requirement.ceilingRequirements).toEqual(["integrations:connect"]);
  });

  it("keeps a ceiling guard mounted after a space re-scope a ceiling requirement", () => {
    // The ceiling is set at authentication; no space moves it.
    const requirement = served(
      rootTableOf((app) => {
        app.use("/api/x/:id/*", rescope());
        app.get("/api/x/:id/pins", requireCeiling("integrations", "read"), ok);
      }),
      "GET",
      "/api/x/{id}/pins",
    );
    expect(requirement.targetSpaceRequirements).toEqual([]);
    expect(requirement.ceilingRequirements).toEqual(["integrations:read"]);
  });

  it("records a ceiling disjunction as ONE `a|b` entry", () => {
    const requirement = served(
      tableOf((sub) =>
        sub.get("/notifications", requireAnyCeiling(["runs:read", "runs:read-all"]), ok),
      ),
      "GET",
      "/api/notifications",
    );
    expect(requirement.ceilingRequirements).toEqual(["runs:read|runs:read-all"]);
    expect(requirement.requirements).toEqual([]);
  });

  it("stamps no permission requirement on the guard itself", () => {
    const guard = requireCeiling("integrations", "read");
    expect(readHandlerMarker(guard, PERMISSION_REQUIREMENT_MARKER)).toBeUndefined();
  });
});

describe("requireAnyPermission", () => {
  it("refuses an empty alternative list at construction", () => {
    // `some()` over nothing is false, so the guard would deny every caller
    // while stamping an empty requirement the catalog reads as "public".
    expect(() => requireAnyPermission([])).toThrow();
  });
});

describe("readHandlerMarker", () => {
  const app = mounted((sub) => sub.post("/agents", requirePermission("agents", "write"), ok));
  const chain = app.routes.filter(
    (route) => route.method === "POST" && route.path === "/api/agents",
  );

  it("reads the requirement through hono's onError() re-wrapping", () => {
    expect(
      chain.map((route) => readHandlerMarker(route.handler, PERMISSION_REQUIREMENT_MARKER)),
    ).toContain("agents:write");
  });

  it("is reading through a real wrapper — a bare property read sees nothing", () => {
    // Fixture check: proves the mount above wraps, so the assertion before it
    // exercises `findTargetHandler` rather than an unwrapped handler.
    const guard = chain[0]!.handler as unknown as Record<symbol, unknown>;
    expect(guard[PERMISSION_REQUIREMENT_MARKER]).toBeUndefined();
  });

  it("returns undefined for a middleware that stamps nothing", () => {
    expect(
      readHandlerMarker(
        async (_c: unknown, next: () => unknown) => next(),
        PERMISSION_REQUIREMENT_MARKER,
      ),
    ).toBeUndefined();
  });
});

describe("isGranted", () => {
  // `isGranted` is a pure function of a `RouteRequirement`, so these are
  // literals: how each shape is DERIVED is pinned by the blocks above, and
  // building four Hono apps here would only re-test that.
  const conjunction: RouteRequirement = {
    requirements: ["agents:write", "agents:run"],
    targetSpaceRequirements: [],
    ceilingRequirements: [],
  };
  const disjunction: RouteRequirement = {
    requirements: ["runs:read|runs:read-all"],
    targetSpaceRequirements: [],
    ceilingRequirements: [],
  };
  const unguarded: RouteRequirement = {
    requirements: [],
    targetSpaceRequirements: [],
    ceilingRequirements: [],
  };
  const targetSpace: RouteRequirement = {
    requirements: [],
    targetSpaceRequirements: ["members:read"],
    ceilingRequirements: [],
  };
  const ceilingOnly: RouteRequirement = {
    requirements: [],
    targetSpaceRequirements: [],
    ceilingRequirements: ["integrations:disconnect"],
  };

  it("needs every entry — two guards mean both", () => {
    expect(isGranted(conjunction, new Set(["agents:write", "agents:run"]))).toBe(true);
    expect(isGranted(conjunction, new Set(["agents:write"]))).toBe(false);
    expect(isGranted(conjunction, new Set(["agents:run"]))).toBe(false);
  });

  it("needs any alternative within one entry", () => {
    expect(isGranted(disjunction, new Set(["runs:read"]))).toBe(true);
    expect(isGranted(disjunction, new Set(["runs:read-all"]))).toBe(true);
    expect(isGranted(disjunction, new Set(["runs:cancel"]))).toBe(false);
  });

  it("grants an unguarded route to a caller holding nothing", () => {
    expect(isGranted(unguarded, new Set())).toBe(true);
  });

  it("ignores target-space requirements — they are shown, never filtered", () => {
    // The caller's own permission set is the wrong set to test them against:
    // the guard runs against the space the path names, so a caller holding
    // nothing here is still granted.
    expect(isGranted(targetSpace, new Set())).toBe(true);
  });

  it("ignores ceiling requirements for a session — they cap a credential, not a role", () => {
    // A session holder with no role grant still acts on what it owns.
    expect(isGranted(ceilingOnly, new Set())).toBe(true);
  });

  it("asks a delegated credential's scopes for each ceiling requirement", () => {
    expect(isGranted(ceilingOnly, new Set(), new Set(["integrations:read"]))).toBe(false);
    expect(isGranted(ceilingOnly, new Set(), new Set(["integrations:disconnect"]))).toBe(true);
    // The role never stands in for the scope.
    expect(isGranted(ceilingOnly, new Set(["integrations:disconnect"]), new Set())).toBe(false);
  });

  it("needs any alternative within one ceiling entry", () => {
    const ceilingDisjunction: RouteRequirement = {
      requirements: [],
      targetSpaceRequirements: [],
      ceilingRequirements: ["runs:read|runs:read-all"],
    };
    expect(isGranted(ceilingDisjunction, new Set(), new Set(["runs:read"]))).toBe(true);
    expect(isGranted(ceilingDisjunction, new Set(), new Set(["runs:read-all"]))).toBe(true);
    expect(isGranted(ceilingDisjunction, new Set(), new Set(["runs:cancel"]))).toBe(false);
  });

  it("judges an ordinary requirement against the permissions, not the ceiling", () => {
    const scopes = new Set(["agents:write", "agents:run"]);
    expect(isGranted(conjunction, new Set(), scopes)).toBe(false);
    expect(isGranted(conjunction, scopes, new Set())).toBe(true);
  });
});
