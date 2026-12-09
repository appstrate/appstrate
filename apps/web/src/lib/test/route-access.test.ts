// SPDX-License-Identifier: Apache-2.0

/**
 * What the compiler cannot prove about the one-declaration-per-route rule
 * (`lib/route-access.ts`). Source-scanned: `app.tsx` pulls in the typed API
 * client, which the bun runner cannot evaluate. The `anyOf` ↔ API guard pin is
 * `apps/api/test/unit/spa-route-access.test.ts`.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { matchRoutes } from "react-router-dom";
import {
  isOverlayPath,
  OVERLAY_NOT_FOUND_PATHS,
  OVERLAY_PREFIXES,
  ROUTE_ACCESS,
  routeVerdict,
  type RoutePath,
} from "../route-access.ts";
import { routeOf } from "../route-match.ts";

const source = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

describe("route declarations", () => {
  const declared = new Set(Object.keys(ROUTE_ACCESS));

  it("mounts every declared route from the PAGES table, never by hand", () => {
    // `PAGES: Record<RoutePath, …>` pairs each route with its declaration at
    // compile time; a hand-written `<Route path=…>` in the main layout or the
    // overlay tree would bypass it.
    const app = source("../../app.tsx");
    const mounted = app.slice(app.indexOf("<MainLayout "));
    expect(mounted.match(/<Route\s+path=/g)).toEqual(["<Route path="]);
    expect(mounted).toContain('<Route path="*"');
    expect(app).toMatch(/const PAGES: Record<RoutePath, ReactNode> =/);
  });

  /** The shell: whatever renders on every page and links into the registry. */
  const SHELL = [
    "components/nav-org.tsx",
    "components/org-switcher.tsx",
    "components/notification-bell.tsx",
    "components/nav-user.tsx",
    "components/app-shell.tsx",
    "components/product-tabs.tsx",
    "components/shell-breadcrumb.tsx",
  ].map((file) => ({ file, text: source(`../../${file}`) }));
  /** Routes outside `MainLayout`, which no declaration covers. */
  const OUTSIDE_MAIN_LAYOUT = new Set(["/onboarding/create"]);
  const links = (text: string) => [...text.matchAll(/\bto(?:=|: )"([^"]+)"/g)].map((m) => m[1]!);
  /** A route gated by its declaration: `canReach`, or `useSpaceAction` / `useSpacesFor`, which read it per space in « Tous les espaces ». */
  const reached = (text: string) =>
    [...text.matchAll(/(?:canReach\(|useSpace(?:Action|sFor)\(\{ route: )"([^"]+)"/g)].map(
      (m) => m[1]!,
    );

  it("points every shell link at a declared route", () => {
    const targets = SHELL.flatMap(({ text }) => [
      ...links(text),
      ...reached(text),
      ...[...text.matchAll(/(?:path|landsOn): "([^"]+)"/g)].map((m) => m[1]!),
    ]);
    // Pinned, so a shell link that moves out of these files or out of reach of
    // the patterns above is a diff here. The settings rail, not the shell,
    // links every settings page.
    expect([...new Set(targets)].sort()).toEqual([
      "/agents",
      "/catalogue",
      "/chat",
      "/dashboard",
      "/files",
      "/integrations",
      "/onboarding/create",
      "/org-settings",
      "/preferences",
      "/runs",
      "/schedules",
      "/skills",
      "/workspace-settings",
    ]);
    expect(targets.filter((t) => !declared.has(t) && !OUTSIDE_MAIN_LAYOUT.has(t))).toEqual([]);
  });

  it("shows a shell link to a gated route only behind `canReach` of that route", () => {
    const allOn = new Proxy({}, { get: () => true });
    const unguarded = SHELL.flatMap(({ file, text }) =>
      links(text)
        .filter((t) => declared.has(t))
        .filter((t) => routeVerdict(t as RoutePath, () => false, true, allOn, false) !== "granted")
        .filter((t) => !reached(text).includes(t))
        .map((t) => `${file} → ${t}`),
    );
    expect(unguarded).toEqual([]);
  });

  it("leaves shell visibility to the declarations, never to a local permission or flag check", () => {
    // A deed is not a destination: the switcher's "add a workspace" asks for the
    // right to CREATE one (`spaces:write`), which no route declaration says; the
    // Chat tab asks whether there is anything to DO there (`chat:write`, else a
    // conversation of one's own to reread), on top of the route's own verdict.
    const DEEDS: Record<string, string[]> = {
      "components/org-switcher.tsx": ["usePermissions(", "can("],
      "components/product-tabs.tsx": ["usePermissions(", "can("],
    };
    const local = SHELL.flatMap(({ file, text }) =>
      (text.match(/\busePermissions\(|\bcan\(|\bfeatures\./g) ?? [])
        .filter((m) => !DEEDS[file]?.includes(m))
        .map((m) => `${file}: ${m}`),
    );
    expect(local).toEqual([]);
  });
});

describe("routeVerdict", () => {
  const none = () => false;

  const studio =
    (...held: string[]) =>
    (p: string) =>
      held.includes(p);

  it("opens a gated route on any one of its permissions", () => {
    expect(routeVerdict("/runs", studio("runs:read-all"), true, {}, false)).toBe("granted");
    expect(routeVerdict("/runs", studio(), true, {}, false)).toBe("denied");
  });

  it("opens none of the Studio's screens without the Studio, whatever else is granted", () => {
    const withoutStudio = () => true;
    expect(routeVerdict("/runs", withoutStudio, false, {}, false)).toBe("denied");
    expect(routeVerdict("/agents/:scope/:name", withoutStudio, false, {}, false)).toBe("denied");
  });

  it("keeps the chat, the overlays and the reader pages without the Studio", () => {
    const withoutStudio = () => true;
    expect(routeVerdict("/chat", withoutStudio, false, { chat: true }, false)).toBe("granted");
    expect(routeVerdict("/workspace-settings/general", withoutStudio, false, {}, false)).toBe(
      "granted",
    );
    expect(routeVerdict("/org-settings/members", withoutStudio, false, {}, false)).toBe("granted");
    expect(routeVerdict("/catalogue/:type", withoutStudio, false, {}, false)).toBe("granted");
    expect(routeVerdict("/files/:fileId", none, true, {}, false)).toBe("granted");
    expect(routeVerdict("/notifications/:id", none, true, {}, false)).toBe("granted");
    expect(routeVerdict("/", none, true, {}, false)).toBe("granted");
  });

  it("treats a route whose module is off as absent, whatever the grants", () => {
    const all = () => true;
    expect(routeVerdict("/chat", all, true, {}, false)).toBe("absent");
    expect(routeVerdict("/chat", all, true, { chat: true }, false)).toBe("granted");
    expect(routeVerdict("/chat", none, true, { chat: true }, false)).toBe("denied");
  });

  it("treats a team-space route as absent in a personal space, whatever the grants", () => {
    // The owner of a personal space holds the admin preset there, and the server
    // still answers 409 `personal_space_*` to every write behind these pages.
    const all = () => true;
    const teamSpaceOnly: RoutePath[] = [
      "/workspace-settings/members",
      "/workspace-settings/api-keys",
      "/workspace-settings/end-users/sso",
      "/workspace-settings/end-users",
    ];
    for (const path of teamSpaceOnly) {
      expect(routeVerdict(path, all, true, { oidc: true }, true)).toBe("absent");
      expect(routeVerdict(path, all, true, { oidc: true }, false)).toBe("granted");
    }
    expect(routeVerdict("/workspace-settings/general", all, true, {}, true)).toBe("granted");
    // Its deletes stay open there, so a row the space holds can always be removed.
    expect(
      routeVerdict(
        "/workspace-settings/end-users/sign-in-methods",
        all,
        true,
        { oidc: true },
        true,
      ),
    ).toBe("granted");
    expect(routeVerdict("/agents", all, true, {}, true)).toBe("granted");
  });

  it("opens an ungated route to a caller holding nothing", () => {
    const open: RoutePath[] = ["/", "/org-settings", "/preferences/general"];
    for (const path of open) expect(routeVerdict(path, none, true, {}, false)).toBe("granted");
  });

  it("opens « Mon accès » to every member of the space, personal space and no Studio included", () => {
    const operator = studio("agents:read", "agents:run", "runs:read");
    const viewer = studio("agents:read", "runs:read");
    for (const can of [none, operator, viewer]) {
      for (const inPersonalSpace of [false, true]) {
        for (const showsStudio of [false, true]) {
          expect(
            routeVerdict("/workspace-settings/my-access", can, showsStudio, {}, inPersonalSpace),
          ).toBe("granted");
        }
      }
    }
  });
});

describe("file reader route", () => {
  it("opens a reader link whatever the current space grants: the link's space judges the file", () => {
    const none = () => false;
    const reader = routeOf("/files/file_1?org=org_1&space=spc_1");
    expect(reader).toBe("/files/:fileId");
    expect(routeVerdict(reader!, none, true, {}, false)).toBe("granted");
    expect(routeVerdict("/files", none, true, {}, false)).toBe("denied");
  });
});

describe("overlay paths", () => {
  it("are the overlay prefixes, segment by segment", () => {
    expect(isOverlayPath("/org-settings")).toBe(true);
    expect(isOverlayPath("/workspace-settings/webhooks/wh_1")).toBe(true);
    expect(isOverlayPath("/preferences/x")).toBe(true);
    expect(isOverlayPath("/catalogueX")).toBe(false);
    expect(isOverlayPath("/org-settingsfoo")).toBe(false);
  });

  // The overlay tree as `app.tsx` mounts it: the declared overlay pages, then the not-found routes.
  const routes = [
    ...Object.keys(ROUTE_ACCESS)
      .filter(isOverlayPath)
      .map((path) => ({ path })),
    ...OVERLAY_NOT_FOUND_PATHS.map((path) => ({ path })),
  ];
  const matched = (url: string) => matchRoutes(routes, url)?.[0]?.route.path;

  it("answer an unknown address under every overlay inside that overlay", () => {
    for (const prefix of OVERLAY_PREFIXES) {
      // One segment under a page that takes a parameter there (`/catalogue/:type`) is that
      // page's to answer; anywhere else, and any deeper, it is the catch-all's.
      const param = Object.keys(ROUTE_ACCESS).find((path) =>
        new RegExp(`^${prefix}/:[^/]+$`).test(path),
      );
      expect(matched(`${prefix}/no-such-page`)).toBe(param ?? `${prefix}/*`);
      expect(matched(`${prefix}/no-such/page`)).toBe(`${prefix}/*`);
    }
    // Below a declared page too: no prefix of it stands in.
    expect(matched("/org-settings/general/no-such-page")).toBe("/org-settings/*");
    // Outside the overlays the main tree answers.
    expect(matched("/agents/no-such-page")).toBeUndefined();
  });

  it("leave every declared overlay page ahead of the not-found catch-all", () => {
    expect(matched("/org-settings/general")).toBe("/org-settings/general");
    expect(matched("/workspace-settings/webhooks/wh_1")).toBe("/workspace-settings/webhooks/:id");
    expect(matched("/catalogue/agent")).toBe("/catalogue/:type");
    expect(matched("/preferences/x")).toBe("/preferences/*");
  });
});

describe("routeOf", () => {
  it("returns a declared pattern as is", () => {
    expect(routeOf("/agents/:scope/:name/runs/:runId")).toBe("/agents/:scope/:name/runs/:runId");
  });

  it("ranks a concrete URL the way the router does: static segments first", () => {
    expect(routeOf("/agents/@acme/triage")).toBe("/agents/:scope/:name");
    expect(routeOf("/agents/@acme/triage/1.2.0")).toBe("/agents/:scope/:name/:version");
    expect(routeOf("/agents/@acme/triage/runs/run_1?tab=logs#x")).toBe(
      "/agents/:scope/:name/runs/:runId",
    );
    expect(routeOf("/integrations/@acme/gmail#settings")).toBe("/integrations/:scope/:name");
    expect(routeOf("/integrations/new/mcp?package=@acme/gmail")).toBe("/integrations/new/mcp");
  });

  it("covers no URL outside the declarations", () => {
    expect(routeOf("/onboarding/create")).toBeUndefined();
    expect(routeOf("/agents/@acme/triage/runs/run_1/logs")).toBeUndefined();
  });

  it("feeds routeVerdict, so a concrete link is judged by its route's gate", () => {
    const runsOnly = (p: string) => p === "runs:read";
    const verdict = (url: string) => routeVerdict(routeOf(url)!, runsOnly, true, {}, false);
    expect(verdict("/agents/@acme/triage/runs/run_1")).toBe("granted");
    expect(verdict("/agents/@acme/triage")).toBe("denied");
  });
});
