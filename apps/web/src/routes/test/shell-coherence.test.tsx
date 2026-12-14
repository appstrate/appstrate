// SPDX-License-Identifier: Apache-2.0

/**
 * The router and the UI agree on one rule: a page's level is its address, and the level's table
 * draws it in the level's shell. Walks every route of the app's tree and of each signed-out state's
 * (`session.tsx`) and asserts that each one sits under exactly one shell, the one of the level its
 * path names (`readAddress`, the grammar every reader of an address uses), not-found pages
 * included; and that every gated route of the app is one `ROUTE_ACCESS` key. The paths are the
 * tables' own: nothing is declared here a third time.
 */

import { describe, expect, it } from "bun:test";
import type { ReactElement } from "react";
import { createMemoryRouter, matchRoutes, type RouteObject } from "react-router";
import { installThemeEnv } from "../../test/theme-env.ts";

// The Instance shell, eager in its tables, reads the theme store on import.
installThemeEnv({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
});

const { NotFoundPage, RouteGate, SpaceScopeGate } = await import("../../components/route-gate.tsx");
const { readAddress } = await import("../../lib/addresses.ts");
const { ROUTE_ACCESS } = await import("../../lib/route-access.ts");
const { SHELL_ROUTE_ID } = await import("../page-route.tsx");
const { appRoutes, authRoutes } = await import("../session.tsx");
const { HostedConnectPage } = await import("../../pages/hosted-connect.tsx");
const { MagicLinkConfirmPage } = await import("../../pages/magic-link-confirm.tsx");

type Level = keyof typeof SHELL_ROUTE_ID;

/** The level an address names, the grammar's: the shell that must draw it. */
const levelOf = (pathname: string): Level => readAddress(pathname).level;

/** The level a shell route's id names: its level's id, or a second mount of it (`<id>:<name>`). */
function levelOfId(id: string | undefined): Level | undefined {
  return (Object.keys(SHELL_ROUTE_ID) as Level[]).find(
    (level) => id === SHELL_ROUTE_ID[level] || id?.startsWith(`${SHELL_ROUTE_ID[level]}:`),
  );
}

/** The app's tree, which carries the signed-in app; and the tree of each state without one. */
const APP = appRoutes(true);
const TREES = {
  app: APP,
  "signed-out": authRoutes("signed-out", true),
  claim: authRoutes("claim", true),
  unverified: authRoutes("unverified", true),
};

/** The hosted connect portal: no page of the four levels, drawn outside every shell. */
const CONNECT = "/connect";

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
    const level = levelOfId(route.id);
    const here = level ? [...shells, level] : shells;
    return route.children?.length
      ? leaves(route.children, path, here)
      : [{ path: path || "/", shells: here, element: route.element }];
  });
}

/** Every route of a tree, layouts included. */
function flatten(routes: RouteObject[]): RouteObject[] {
  return routes.flatMap((route) => [route, ...flatten(route.children ?? [])]);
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
      for (const leaf of all.filter((leaf) => leaf.path !== CONNECT)) {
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

  it("builds one data router, its route ids unique", () => {
    expect(() => createMemoryRouter(APP).dispose()).not.toThrow();
  });

  it("mounts every declared page (`ROUTE_ACCESS`) exactly once", () => {
    const gated = flatten(APP).flatMap((route) => {
      const gate = route.element as ReactElement<{ path: string }>;
      return typeOf(gate) === RouteGate ? [gate.props.path] : [];
    });
    expect(gated.sort()).toEqual(Object.keys(ROUTE_ACCESS).sort());
  });

  it("draws the addresses honoured in every session state outside the session's tree", () => {
    // The page alone or in its shell.
    const page = (url: string) => {
      const matches = matchRoutes(APP, url) ?? [];
      return {
        page: typeOf(matches[matches.length - 1]?.route.element),
        shells: matches.map((m) => levelOfId(m.route.id)).filter((level) => level !== undefined),
      };
    };
    expect(page(CONNECT)).toEqual({ page: HostedConnectPage, shells: [] });
    expect(page("/magic-link/confirm")).toEqual({
      page: MagicLinkConfirmPage,
      shells: ["instance"],
    });
  });
});

/** The shell an address renders inside, and what its page is. */
function answer(url: string) {
  const matches = matchRoutes(APP, url) ?? [];
  const shell = matches.map((m) => levelOfId(m.route.id)).find((level) => level !== undefined);
  return {
    shell: shell ?? "none",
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
