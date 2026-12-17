// SPDX-License-Identifier: Apache-2.0

/**
 * A write to a level that governs every space must refuse a credential confined to a space, on
 * every door: a delegated client pinned to one space must not reach the organization's defaults
 * through a neighbouring route. The routes are read off Hono's real route table.
 */

import { describe, it, expect } from "bun:test";
import { getTestApp } from "../helpers/app.ts";
import { isOrgWideCredentialGuard } from "../../src/middleware/require-org-wide-credential.ts";

const app = getTestApp();

/** Every non-GET route under these prefixes governs every space. */
const ORG_LEVEL_PREFIXES = ["/api/org-integrations", "/api/org-packages"] as const;

/** Named single doors outside those prefixes. */
const ORG_LEVEL_WRITES = ["PUT /api/models/default", "PUT /api/proxies/default"] as const;

/**
 * Routes under a prefix that write no level of their own: the handler judges each named space.
 */
const PER_SPACE_EXEMPT: Readonly<Record<string, string>> = {
  "POST /api/org-packages/:scope/:name/settings/reset":
    "clears the overrides of the spaces it names, each judged in the handler; a space-confined credential resets its own space",
  "POST /api/org-integrations/:scope/:name/pins/:agentPackageId/reset":
    "deletes the own admin pins of the spaces it names, each judged in the handler; a space-confined credential is refused there, never holding integrations:configure",
  "POST /api/org-integrations/:scope/:name/default/reset":
    "deletes the own defaults of the spaces it names, each judged in the handler; a space-confined credential is refused there, never holding integrations:configure",
  "POST /api/org-integrations/:scope/:name/tool-policy/space-blocks/:toolName/reset":
    "lifts the own tool blocks of the spaces it names, each judged in the handler; a dashboard session only, and a space-confined credential is refused there, never holding integrations:configure",
};

const normalize = (path: string) => path.replace(/\{.*?\}(?=\/|$)/g, "");

function chains(): Map<string, unknown[]> {
  const map = new Map<string, unknown[]>();
  for (const route of app.routes) {
    if (route.method === "ALL" || route.method === "GET") continue;
    const key = `${route.method} ${normalize(route.path)}`;
    const chain = map.get(key);
    if (chain) chain.push(route.handler);
    else map.set(key, [route.handler]);
  }
  return map;
}

describe("organization-level writes require an unconfined credential", () => {
  it("mounts requireOrgWideCredential() on every write of the organization level", () => {
    const missing: string[] = [];
    let seen = 0;
    for (const [key, chain] of chains()) {
      const path = key.slice(key.indexOf(" ") + 1);
      const inScope =
        ORG_LEVEL_PREFIXES.some((prefix) => path.startsWith(`${prefix}/`)) ||
        (ORG_LEVEL_WRITES as readonly string[]).includes(key);
      if (!inScope || key in PER_SPACE_EXEMPT) continue;
      seen++;
      if (!chain.some(isOrgWideCredentialGuard)) missing.push(key);
    }
    expect(seen).toBeGreaterThan(10);
    expect(
      missing,
      `Writes of the organization level without requireOrgWideCredential():\n${missing.join("\n")}\n` +
        `Mount requireOrgWideCredential() (middleware/require-org-wide-credential.ts) after the permission guard, ` +
        `or, if the route writes no level of its own, add it to PER_SPACE_EXEMPT with the reason.`,
    ).toEqual([]);
  });

  it("finds every named door and every exemption on the route table", () => {
    const keys = new Set(chains().keys());
    for (const key of [...ORG_LEVEL_WRITES, ...Object.keys(PER_SPACE_EXEMPT)]) {
      expect(keys.has(key), `${key} is no longer a route: remove it from this list`).toBe(true);
    }
  });
});
