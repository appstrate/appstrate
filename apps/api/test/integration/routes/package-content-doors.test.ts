// SPDX-License-Identifier: Apache-2.0

/**
 * The CONTENT doors of a package, read off Hono's route table (#2689). Each mounts the one
 * content read (`requirePackageContentRead` / `requireForkSourceRead`, marked
 * `isPackageContentRead`), which asks `<type>:read` where the package is placed, and none mounts a
 * read guard judged in the request's space: that conjunction is what the rule removed (RBAC spec
 * §6.9). The execution doors (`isActiveAgentGate`) are not content doors.
 */

import { describe, expect, it } from "bun:test";
import { PERMISSION_REQUIREMENT_MARKER } from "@appstrate/core/permissions";
import { getTestApp } from "../../helpers/app.ts";
import { isActiveAgentGate, isPackageContentRead } from "../../../src/middleware/guards.ts";
import { readHandlerMarker } from "../../../src/middleware/handler-marker.ts";
import {
  ceilingRequirementOf,
  isPermissionGuard,
} from "../../../src/middleware/require-permission.ts";

const app = getTestApp();

/** `"METHOD /path" -> handlers in mount order`, param constraints stripped. */
function routeChains(): Map<string, unknown[]> {
  const chains = new Map<string, unknown[]>();
  for (const route of app.routes) {
    const key = `${route.method} ${route.path.replace(/\{.*?\}(?=\/|$)/g, "")}`;
    const chain = chains.get(key);
    if (chain) chain.push(route.handler);
    else chains.set(key, [route.handler]);
  }
  return chains;
}

/** The path shapes of a content door: what hands over a package's definition or bytes. */
const CONTENT_SHAPE = [
  /^GET \/api\/packages\/(agents|skills|integrations)\/:scope\/:name(\/versions(\/info|\/:version)?)?$/,
  /^GET \/api\/packages\/:scope\/:name\/(files|files\/content|:version\/download)$/,
  /^POST \/api\/packages\/:scope\/:name\/fork$/,
  /^(GET|PATCH) \/api\/org-packages\/:scope\/:name\/settings$/,
  /^POST \/api\/org-packages\/:scope\/:name\/settings\/reset$/,
];

const typed = (type: string) =>
  ["", "/versions", "/versions/info", "/versions/:version"].map(
    (suffix) => `GET /api/packages/${type}/:scope/:name${suffix}`,
  );

const EXPECTED = [
  ...typed("agents"),
  ...typed("skills"),
  ...typed("integrations"),
  "GET /api/packages/:scope/:name/files",
  "GET /api/packages/:scope/:name/files/content",
  "GET /api/packages/:scope/:name/:version/download",
  "POST /api/packages/:scope/:name/fork",
  "GET /api/org-packages/:scope/:name/settings",
  "PATCH /api/org-packages/:scope/:name/settings",
  "POST /api/org-packages/:scope/:name/settings/reset",
].sort();

/** A guard asking a read (`<type>:read`, or the `agents:run` sight) of the space the request entered. */
function isRequestSpaceReadGuard(handler: unknown): boolean {
  const required = readHandlerMarker(handler, PERMISSION_REQUIREMENT_MARKER);
  return (
    isPermissionGuard(handler) &&
    typeof required === "string" &&
    required.split("|").some((permission) => /:(read|run)$/.test(permission))
  );
}

describe("the package content doors", () => {
  const chains = routeChains();
  const marked = [...chains].filter(([, chain]) => chain.some(isPackageContentRead));

  it("are exactly the routes of a content shape, each mounting the content read", () => {
    const shaped = [...chains.keys()].filter((key) => CONTENT_SHAPE.some((re) => re.test(key)));
    expect(shaped.sort()).toEqual(EXPECTED);
    expect(marked.map(([key]) => key).sort()).toEqual(EXPECTED);
  });

  it("declare a guard ahead of the content read and no read guard of the request's space", () => {
    const offenders = marked.flatMap(([key, chain]) => {
      const gateAt = chain.findIndex(isPackageContentRead);
      const declared = chain
        .slice(0, gateAt)
        .some((handler) => ceilingRequirementOf(handler) !== null || isPermissionGuard(handler));
      return [
        ...(declared ? [] : [`${key}: no guard declared ahead of the content read`]),
        ...(chain.some(isRequestSpaceReadGuard) ? [`${key}: a request-space read guard`] : []),
      ];
    });
    expect(offenders).toEqual([]);
    // CONTROL: the listing, a door of the request's space, is recognised as one.
    expect(chains.get("GET /api/packages/agents")!.some(isRequestSpaceReadGuard)).toBe(true);
  });

  it("leave the execution doors to the activation gate", () => {
    const both = [...chains]
      .filter(([, chain]) => chain.some(isActiveAgentGate) && chain.some(isPackageContentRead))
      .map(([key]) => key);
    expect(both).toEqual([]);
    expect([...chains.values()].some((chain) => chain.some(isActiveAgentGate))).toBe(true);
  });
});
