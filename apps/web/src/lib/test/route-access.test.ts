// SPDX-License-Identifier: Apache-2.0

/**
 * What the compiler cannot prove about the route declarations (`lib/route-access.ts`, joined from
 * the frames' tables in `routes/access/`). Source-scanned where a frame's React table is
 * concerned: those pull in the typed API client, which the bun runner cannot evaluate. The
 * `anyOf` ↔ API guard pin is `apps/api/test/unit/spa-route-access.test.ts`.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  acceptsScope,
  isSettingsIndex,
  isStudioRoute,
  ROUTE_ACCESS,
  routeVerdict,
  settingsScopeFromPath,
  switchFallbackOf,
  type RoutePath,
} from "../route-access.ts";
import { routeOf } from "../route-match.ts";
import { ACCOUNT_ROUTES } from "../../routes/access/account.ts";
import { ORGANIZATION_ROUTES } from "../../routes/access/organization.ts";
import { CHAT_ROUTES, STUDIO_ROUTES } from "../../routes/access/work.ts";

const source = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

describe("route declarations", () => {
  it("keeps each frame's routes under its own prefix", () => {
    for (const path of Object.keys(STUDIO_ROUTES)) expect(path).toStartWith("/o/:org/s/:space/");
    for (const path of Object.keys(CHAT_ROUTES)) {
      expect(path).toMatch(/^\/o\/:org\/s\/:space\/chat(\/|$)/);
    }
    for (const path of Object.keys(ORGANIZATION_ROUTES)) {
      expect(path).toMatch(/^\/o\/:org\/(catalogue|packages|settings|me)(\/|$)/);
    }
    for (const path of Object.keys(ACCOUNT_ROUTES)) expect(path).toMatch(/^\/account(\/|$)/);
  });

  it("declares no former address", () => {
    const former =
      /^\/(agents|skills|integrations|runs|files|schedules|notifications|dashboard|catalogue|chat|org-settings|workspace-settings|preferences)(\/|$)/;
    expect(Object.keys(ROUTE_ACCESS).filter((path) => former.test(path))).toEqual([]);
    // The chat named no space before it became a rest of the Work scope.
    expect(Object.keys(ROUTE_ACCESS).filter((path) => path.startsWith("/o/:org/chat"))).toEqual([]);
  });

  it("answers not-found at the two addresses « Applications » replaced", () => {
    for (const former of ["/o/:org/me/mcp-access", "/o/:org/settings/access-grants"]) {
      expect(former in ROUTE_ACCESS).toBe(false);
    }
    expect(routeVerdict("/o/:org/me/apps", () => false, false, { oidc: true }, false)).toBe(
      "granted",
    );
  });

  it("mounts every declared page from its frame's route table", () => {
    const tables = ["work", "organization", "account"].map((f) => source(`../../routes/${f}.tsx`));
    const unmounted = Object.keys(ROUTE_ACCESS).filter(
      (path) => !tables.some((text) => text.includes(`"${path}"`)),
    );
    expect(unmounted).toEqual([]);
  });
});

describe("scope acceptance", () => {
  it("tells the Studio's routes, which name a space, from every other frame's", () => {
    expect(isStudioRoute("/o/:org/s/:space/agents")).toBe(true);
    expect(isStudioRoute("/o/:org/s/:space/settings/members")).toBe(true);
    expect(isStudioRoute("/o/:org/s/:space/chat")).toBe(false);
    expect(isStudioRoute("/o/:org/settings/members")).toBe(false);
    expect(isStudioRoute("/account/general")).toBe(false);
  });

  it("refuses `all` to the space settings and to a creation in one space", () => {
    expect(acceptsScope("/o/:org/s/:space/settings/general", "all")).toBe(false);
    expect(acceptsScope("/o/:org/s/:space/settings", "all")).toBe(false);
    expect(acceptsScope("/o/:org/s/:space/integrations/new/mcp", "all")).toBe(false);
    expect(acceptsScope("/o/:org/s/:space/settings/general", "spc_1")).toBe(true);
  });

  it("opens lists, package pages and single resources in either scope", () => {
    for (const path of [
      "/o/:org/s/:space/agents",
      "/o/:org/s/:space/agents/:scope/:name",
      "/o/:org/s/:space/agents/:scope/:name/runs/:runId",
      "/o/:org/s/:space/files/:fileId",
      "/o/:org/s/:space/dashboard",
    ] as const) {
      expect(acceptsScope(path, "all")).toBe(true);
      expect(acceptsScope(path, "spc_1")).toBe(true);
    }
  });

  it("names no scope outside the Studio", () => {
    expect(acceptsScope("/o/:org/settings/members", "all")).toBe(true);
    expect(acceptsScope("/account/general", null)).toBe(true);
  });

  it("sends a single-space resource to its parent page on a switch", () => {
    expect(switchFallbackOf("/o/:org/s/:space/agents/:scope/:name/runs/:runId")).toBe("runs");
    expect(switchFallbackOf("/o/:org/s/:space/schedules/:id")).toBe("schedules");
    expect(switchFallbackOf("/o/:org/s/:space/files/:fileId")).toBe("files");
    expect(switchFallbackOf("/o/:org/s/:space/notifications/:id")).toBe("dashboard");
    expect(switchFallbackOf("/o/:org/s/:space/agents/:scope/:name")).toBeUndefined();
    expect(switchFallbackOf("/o/:org/s/:space/chat")).toBeUndefined();
  });
});

describe("settings scopes", () => {
  it("reads the scope a concrete address lies under", () => {
    expect(settingsScopeFromPath("/o/acme/settings/members")).toBe("organization");
    expect(settingsScopeFromPath("/o/acme/me/access")).toBe("me");
    expect(settingsScopeFromPath("/o/acme/s/spc_1/settings/webhooks/wh_1")).toBe("workspace");
    expect(settingsScopeFromPath("/account/security")).toBe("account");
    expect(settingsScopeFromPath("/o/acme/catalogue/agent")).toBeUndefined();
    expect(settingsScopeFromPath("/o/acme/s/all/agents")).toBeUndefined();
  });

  it("tells a scope's index from its pages", () => {
    expect(isSettingsIndex("/account")).toBe(true);
    expect(isSettingsIndex("/o/acme/settings")).toBe(true);
    expect(isSettingsIndex("/o/acme/me")).toBe(true);
    expect(isSettingsIndex("/o/acme/s/spc_1/settings")).toBe(false);
    expect(isSettingsIndex("/o/acme/settings/general")).toBe(false);
  });
});

describe("routeVerdict", () => {
  const none = () => false;
  const holding =
    (...held: string[]) =>
    (p: string) =>
      held.includes(p);

  it("opens a gated route on any one of its permissions", () => {
    const runs: RoutePath = "/o/:org/s/:space/runs";
    expect(routeVerdict(runs, holding("runs:read-all"), true, {}, false)).toBe("granted");
    expect(routeVerdict(runs, holding(), true, {}, false)).toBe("denied");
  });

  it("opens none of the Studio's screens without the Studio, whatever else is granted", () => {
    const all = () => true;
    expect(routeVerdict("/o/:org/s/:space/runs", all, false, {}, false)).toBe("denied");
    expect(routeVerdict("/o/:org/s/:space/agents/:scope/:name", all, false, {}, false)).toBe(
      "denied",
    );
  });

  it("keeps the chat, the Organization frame and the reader pages without the Studio", () => {
    const all = () => true;
    expect(routeVerdict("/o/:org/s/:space/chat", all, false, { chat: true }, false)).toBe(
      "granted",
    );
    expect(routeVerdict("/o/:org/settings/members", all, false, {}, false)).toBe("granted");
    expect(routeVerdict("/o/:org/catalogue/:type", all, false, {}, false)).toBe("granted");
    expect(routeVerdict("/o/:org/s/:space/files/:fileId", none, true, {}, false)).toBe("granted");
    expect(routeVerdict("/o/:org/s/:space/notifications/:id", none, true, {}, false)).toBe(
      "granted",
    );
  });

  it("treats a route whose module is off as absent, whatever the grants", () => {
    const all = () => true;
    expect(routeVerdict("/o/:org/s/:space/chat", all, true, {}, false)).toBe("absent");
    expect(routeVerdict("/o/:org/s/:space/chat", none, true, { chat: true }, false)).toBe("denied");
    expect(routeVerdict("/account/devices", all, true, {}, false)).toBe("absent");
    expect(routeVerdict("/account/devices", none, true, { oidc: true }, false)).toBe("granted");
  });

  it("opens « Moi ici › Applications » while one of the modules filling it loads, never empty", () => {
    const all = () => true;
    expect(routeVerdict("/o/:org/me/apps", all, true, {}, false)).toBe("absent");
    expect(routeVerdict("/o/:org/me/apps", none, true, { oidc: true }, false)).toBe("granted");
    expect(routeVerdict("/o/:org/me/apps", none, true, { mcp: true }, false)).toBe("granted");
  });

  it("serves « Mes connexions » from the Account frame only", () => {
    expect(routeVerdict("/account/connections", none, true, {}, false)).toBe("granted");
    expect(Object.keys(ROUTE_ACCESS)).not.toContain("/o/:org/me/connections");
  });

  it("treats a team-space route as absent in a personal space, whatever the grants", () => {
    const all = () => true;
    const teamSpaceOnly: RoutePath[] = [
      "/o/:org/s/:space/settings/members",
      "/o/:org/s/:space/settings/api-keys",
      "/o/:org/s/:space/settings/end-users/sso",
      "/o/:org/s/:space/settings/end-users",
    ];
    for (const path of teamSpaceOnly) {
      expect(routeVerdict(path, all, true, { oidc: true }, true)).toBe("absent");
      expect(routeVerdict(path, all, true, { oidc: true }, false)).toBe("granted");
    }
    expect(routeVerdict("/o/:org/s/:space/settings/general", all, true, {}, true)).toBe("granted");
    expect(
      routeVerdict(
        "/o/:org/s/:space/settings/end-users/sign-in-methods",
        all,
        true,
        { oidc: true },
        true,
      ),
    ).toBe("granted");
  });

  it("opens an ungated route to a caller holding nothing", () => {
    const open: RoutePath[] = ["/o/:org/settings", "/account/general", "/o/:org/me/access"];
    for (const path of open) expect(routeVerdict(path, none, true, {}, false)).toBe("granted");
  });
});

describe("routeOf", () => {
  it("returns a declared pattern as is", () => {
    expect(routeOf("/o/:org/s/:space/agents/:scope/:name/runs/:runId")).toBe(
      "/o/:org/s/:space/agents/:scope/:name/runs/:runId",
    );
  });

  it("ranks a concrete address the way the router does: static segments first", () => {
    expect(routeOf("/o/acme/s/all/agents/@acme/triage")).toBe(
      "/o/:org/s/:space/agents/:scope/:name",
    );
    expect(routeOf("/o/acme/s/spc_1/agents/@acme/triage/runs/run_1?tab=logs#x")).toBe(
      "/o/:org/s/:space/agents/:scope/:name/runs/:runId",
    );
    expect(routeOf("/o/acme/s/spc_1/integrations/new/mcp")).toBe(
      "/o/:org/s/:space/integrations/new/mcp",
    );
    expect(routeOf("/o/acme/catalogue/skill")).toBe("/o/:org/catalogue/:type");
    expect(routeOf("/o/acme/packages/@acme/notes")).toBe("/o/:org/packages/:scope/:name");
    expect(routeOf("/o/acme/packages/@acme/notes/versions/1.2.0")).toBe(
      "/o/:org/packages/:scope/:name/versions/:version",
    );
  });

  it("covers no Studio page of a skill nor a version page: a package's versions are on its sheet", () => {
    expect(routeOf("/o/acme/s/spc_1/skills/@acme/notes")).toBeUndefined();
    expect(routeOf("/o/acme/s/all/skills/@acme/notes/1.0.0")).toBeUndefined();
    expect(routeOf("/o/acme/s/spc_1/agents/@acme/triage/1.2.0")).toBeUndefined();
  });

  it("covers no address outside the declarations", () => {
    expect(routeOf("/onboarding/create")).toBeUndefined();
    expect(routeOf("/o/acme/onboarding/plan")).toBeUndefined();
    expect(routeOf("/agents")).toBeUndefined();
    expect(routeOf("/o/acme/s/spc_1/agents/@acme/triage/runs/run_1/logs")).toBeUndefined();
  });
});
