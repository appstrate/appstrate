// SPDX-License-Identifier: Apache-2.0

/**
 * The router and the UI agree on one rule: a page's level is its address, and the level's table
 * draws it in the level's shell. Walks every route of the four tables as `app.tsx` mounts them and
 * asserts that each one sits under exactly one shell, the one of the level its path names
 * (`readAddress`, the grammar every reader of an address uses), not-found pages included. The
 * paths are the tables' own: nothing is declared here a third time.
 */

import { describe, expect, it } from "bun:test";
import { createRoutesFromElements, matchRoutes, Route, type RouteObject } from "react-router-dom";
import { installThemeEnv } from "../../test/theme-env.ts";

// The Instance shell, eager in its tables, reads the theme store on import.
installThemeEnv({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
});

const { NotFoundPage, OrgScopeGate, SpaceScopeGate } =
  await import("../../components/route-gate.tsx");
const { readAddress } = await import("../../lib/addresses.ts");
const { ROUTE_ACCESS } = await import("../../lib/route-access.ts");
const { SHELL_ROUTE_ID } = await import("../page-route.tsx");
const instance = await import("../instance.tsx");
const { accountRoutes } = await import("../account.tsx");
const { organizationRoutes } = await import("../organization.tsx");
const { workRoutes } = await import("../work.tsx");

type Level = keyof typeof SHELL_ROUTE_ID;

/** The level an address names, the grammar's: the shell that must draw it. */
const levelOf = (pathname: string): Level => readAddress(pathname).level;

const LEVEL_OF_ID = Object.fromEntries(
  Object.entries(SHELL_ROUTE_ID).map(([level, id]) => [id, level as Level]),
);

// Each tree as `app.tsx` mounts it; the signed-in one carries three of the four tables.
const TREES: Record<string, RouteObject[]> = {
  "signed out": createRoutesFromElements(instance.signedOutRoutes(true)),
  claim: createRoutesFromElements(instance.claimRoutes),
  "magic link": createRoutesFromElements(instance.magicLinkConfirmRoutes),
  "e-mail check": createRoutesFromElements(instance.verifyEmailRoutes),
  "signed in": createRoutesFromElements(
    <>
      {instance.signedInInstanceRoutes(true)}
      {accountRoutes}
      <Route path="/o/:org" element={<OrgScopeGate unknown={null} />}>
        {organizationRoutes}
        {workRoutes}
      </Route>
    </>,
  ),
};

/** A route's full path: an absolute child path is the tables' own convention. */
function join(parent: string, path: string | undefined): string {
  if (path === undefined) return parent;
  if (path.startsWith("/")) return path;
  return `${parent.replace(/\/$/, "")}/${path}`;
}

interface Leaf {
  path: string;
  shells: Level[];
  element: unknown;
}

function leaves(routes: RouteObject[], parent = "", shells: Level[] = []): Leaf[] {
  return routes.flatMap((route) => {
    const path = join(parent, route.path);
    const here = route.id && LEVEL_OF_ID[route.id] ? [...shells, LEVEL_OF_ID[route.id]!] : shells;
    return route.children?.length
      ? leaves(route.children, path, here)
      : [{ path: path || "/", shells: here, element: route.element }];
  });
}

/** Every route's full path, layouts included. */
function paths(routes: RouteObject[], parent = ""): string[] {
  return routes.flatMap((route) => {
    const path = join(parent, route.path);
    return [path, ...paths(route.children ?? [], path)];
  });
}

/** A concrete address for a route's pattern: each parameter given a value the grammar accepts. */
function sample(pattern: string): string {
  return pattern
    .replace(":org", "acme")
    .replace(":space", "spc_1")
    .replace(":scope", "@acme")
    .replace(/:[a-zA-Z]+\??/g, "x")
    .replace(/\*$/, "x");
}

const typeOf = (element: unknown) => (element as { type?: unknown } | undefined)?.type;

describe("every route of the four tables", () => {
  for (const [name, tree] of Object.entries(TREES)) {
    it(`is drawn in exactly one shell, its level's (${name})`, () => {
      const all = leaves(tree);
      expect(all.length).toBeGreaterThan(0);
      for (const leaf of all) {
        expect({ path: leaf.path, shells: leaf.shells.length }).toEqual({
          path: leaf.path,
          shells: 1,
        });
        // One address outside a space is the Work table's: the organization's bare address, a
        // redirect into a space (`switchOrg` keeps the Work shell mounted through it).
        const expected = leaf.path === "/o/:org" ? "work" : levelOf(sample(leaf.path));
        expect({ path: leaf.path, shell: leaf.shells[0] }).toEqual({
          path: leaf.path,
          shell: expected,
        });
      }
    });
  }

  it("mounts every declared page (`ROUTE_ACCESS`)", () => {
    const mounted = new Set(paths(TREES["signed in"]!));
    expect(Object.keys(ROUTE_ACCESS).filter((path) => !mounted.has(path))).toEqual([]);
  });

  it("declares the onboarding's steps that name an organization in the Organization table", () => {
    const steps = leaves(TREES["signed in"]!).filter((leaf) =>
      leaf.path.startsWith("/o/:org/onboarding/"),
    );
    expect(steps.length).toBeGreaterThan(0);
    for (const step of steps) expect(step.shells).toEqual(["organization"]);
  });
});

/** The shell an address renders inside, and what its page is. */
function answer(url: string) {
  const matches = matchRoutes(TREES["signed in"]!, url) ?? [];
  const shell = matches.find((m) => m.route.id && LEVEL_OF_ID[m.route.id])?.route.id;
  return {
    shell: shell ? LEVEL_OF_ID[shell] : "none",
    notFound: typeOf(matches[matches.length - 1]?.route.element) === NotFoundPage,
    spaceGate: matches.some((m) => typeOf(m.route.element) === SpaceScopeGate),
  };
}

describe("an address no table declares", () => {
  it("is said not to exist in the shell of its level", () => {
    expect(answer("/no-such-page")).toEqual({
      shell: "instance",
      notFound: true,
      spaceGate: false,
    });
    expect(answer("/account/no-such-page")).toMatchObject({ shell: "account", notFound: true });
    expect(answer("/o/acme/no-such-page")).toMatchObject({ shell: "organization", notFound: true });
    expect(answer("/o/acme/s/spc_1/no-such-page")).toMatchObject({ shell: "work", notFound: true });
    expect(answer("/o/acme/s/all/agents/@a/b/no/such")).toMatchObject({
      shell: "work",
      notFound: true,
    });
  });

  it("leaves a refused space segment to the space gate, inside the Work shell", () => {
    expect(answer("/o/acme/s/bogus/agents")).toMatchObject({ shell: "work", spaceGate: true });
  });

  it("keeps declared pages ahead of the not-found routes", () => {
    expect(answer("/o/acme/s/spc_1/agents")).toMatchObject({ shell: "work", notFound: false });
    expect(answer("/o/acme/settings/members")).toMatchObject({
      shell: "organization",
      notFound: false,
    });
    expect(answer("/account/security")).toMatchObject({ shell: "account", notFound: false });
    expect(answer("/o/acme/onboarding/plan")).toMatchObject({
      shell: "organization",
      notFound: false,
    });
  });
});
