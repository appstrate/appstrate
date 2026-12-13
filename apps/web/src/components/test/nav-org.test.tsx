// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { QueryClient } from "@tanstack/react-query";
import { SidebarProvider } from "@appstrate/ui/components/sidebar";
import type { components } from "../../api/client.ts";
import type { StudioRest } from "../../lib/addresses.ts";
import { NavOrg } from "../nav-org.tsx";
import { memberSpaceClient, renderInSpace, testSpace } from "../../test/space-context.ts";
import i18n, { i18nReady } from "../../i18n.ts";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: { webhooks: true }, trustedOrigins: [] },
  location: { pathname: "/" },
});

await i18nReady;
await i18n.changeLanguage("fr");

function navFor(
  permissions: string[],
  spaces: ReturnType<typeof testSpace>[] = [testSpace("spc_a", permissions)],
  overview = false,
  rest: StudioRest = "dashboard",
  onClient: (queryClient: QueryClient) => void = () => {},
): string {
  // The working space grants `permissions` unless the test lists its own.
  const queryClient = memberSpaceClient(spaces);
  onClient(queryClient);
  const org: components["schemas"]["Organization"] = {
    id: "org_1",
    name: "Nav",
    slug: "nav",
    icon: null,
    color: null,
    role: "owner",
    deleting_at: null,
    // Synthetic: the set stands for a space's.
    permissions,
    createdAt: "2026-09-05T00:00:00Z",
  };
  queryClient.setQueryData(["orgs"], [org]);
  return renderInSpace(
    <SidebarProvider>
      <NavOrg />
    </SidebarProvider>,
    {
      spanning: overview,
      // The sidebar sits in no page space.
      readSpace: false,
      spaceId: spaces[0]?.id ?? null,
      queryClient,
      rest,
    },
  );
}

describe("the main navigation", () => {
  it("draws no Construire heading over a role that reaches none of its entries", () => {
    const html = navFor(["runs:read", "files:read"]);
    expect(html).toContain("<span>Runs</span>");
    expect(html).not.toContain("Construire");
  });

  it("ends Construire with Planifications, after Intégrations, and keeps Activité for what happened", () => {
    const html = navFor([
      "agents:read",
      "skills:read",
      "integrations:read",
      "schedules:read",
      "files:read",
      "runs:read",
    ]);
    const at = (label: string) => html.indexOf(`<span>${label}</span>`);
    const order = [
      "Activité",
      "Fichiers",
      "Runs",
      "Construire",
      "Agents",
      "Skills",
      "Intégrations",
      "Planifications",
    ].map((label) =>
      label === "Activité" || label === "Construire" ? html.indexOf(label) : at(label),
    );
    expect(order.every((position) => position >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});

describe("the navigation in « Tous les espaces »", () => {
  // The working space reads no run; another one does.
  const spaces = [
    testSpace("spc_a", ["agents:read", "skills:read", "files:read"]),
    testSpace("spc_b", ["runs:read", "schedules:read"]),
  ];
  const working = ["agents:read", "skills:read", "files:read"];

  it("shows the dashboard and every list some space admits, whatever the working space reads", () => {
    const html = navFor(working, spaces, true);
    for (const label of ["Dashboard", "Fichiers", "Runs", "Agents", "Skills", "Planifications"]) {
      expect(html).toContain(`<span>${label}</span>`);
    }
    // No space reads integrations.
    expect(html).not.toContain("<span>Intégrations</span>");
  });

  it("leaves the navigation of the working space as it was in one space", () => {
    const html = navFor(working, spaces, false);
    expect(html).toContain("<span>Agents</span>");
    expect(html).toContain("<span>Dashboard</span>");
    expect(html).not.toContain("<span>Runs</span>");
  });

  it("marks the entry a run's detail sits under, as in one space", () => {
    const html = navFor(working, spaces, true, "agents/@acme/reporter/runs/run_1");
    const active = [...html.matchAll(/<a[^>]*data-active="true"[^>]*>/g)].map((m) => m[0]);
    expect(active).toHaveLength(1);
    expect(active[0]).toContain('href="/o/acme/s/all/agents"');
  });

  it("asks one definition of a run in flight in both modes: the runs queued or running", () => {
    // In one space the working space must read runs for the Runs entry to show at all.
    const asked = (overview: boolean) => {
      let queryClient: QueryClient | undefined;
      const listed = overview
        ? spaces
        : [testSpace("spc_a", [...working, "runs:read"]), spaces[1]!];
      navFor(working, listed, overview, "dashboard", (qc) => {
        queryClient = qc;
      });
      return queryClient!
        .getQueryCache()
        .findAll()
        .filter((query) => (query.options as { enabled?: unknown }).enabled !== false)
        .map((query) => query.queryKey);
    };
    for (const overview of [true, false]) {
      const keys = asked(overview);
      expect(keys.map((key) => key[0])).not.toContain("agents");
      const runs = keys.filter((key) => key[0] === "paginated-runs");
      expect(runs.length).toBeGreaterThan(0);
      expect(JSON.stringify(runs)).toContain("pending,running");
    }
  });
});

describe("the space's settings group", () => {
  const ADMIN = [
    "space-settings:write",
    "space-members:read",
    "api-keys:read",
    "webhooks:read",
    "end-users:read",
  ];
  const labels = ["Général", "Membres", "Clés API", "Webhooks", "Utilisateurs finaux"];
  const at = (html: string, label: string) => html.indexOf(`<span>${label}</span>`);

  it("lists the entries of the settings rail, in its order, after Construire", () => {
    const html = navFor([...ADMIN, "agents:read"]);
    const heading = html.indexOf("Espace de travail");
    expect(heading).toBeGreaterThan(html.indexOf("Construire"));
    const order = labels.map((label) => at(html, label));
    expect(order.every((position) => position > heading)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(html).toContain('href="/o/acme/s/spc_a/settings/general"');
    expect(html).toContain('href="/o/acme/s/spc_a/settings/end-users"');
  });

  it("holds neither general, members nor API keys in a personal space", () => {
    const personal = { ...testSpace("spc_a", ADMIN), personal: true };
    const html = navFor(ADMIN, [personal]);
    expect(html).toContain("Espace de travail");
    expect(at(html, "Webhooks")).toBeGreaterThan(-1);
    expect(html).not.toContain('href="/o/acme/s/spc_a/settings/general"');
    for (const label of ["Membres", "Clés API", "Utilisateurs finaux"]) {
      expect(at(html, label)).toBe(-1);
    }
  });

  it("is absent in « Tous les espaces » and when no entry is reachable", () => {
    expect(navFor(ADMIN, [testSpace("spc_a", ADMIN)], true)).not.toContain("Espace de travail");
    expect(navFor(["agents:read"])).not.toContain("Espace de travail");
  });

  it("marks the entry the page sits under, a webhook's page marking Webhooks", () => {
    const html = navFor(ADMIN, undefined, false, "settings/webhooks/wh_1");
    const active = [...html.matchAll(/<a[^>]*data-active="true"[^>]*>/g)].map((m) => m[0]);
    expect(active).toHaveLength(1);
    expect(active[0]).toContain('href="/o/acme/s/spc_a/settings/webhooks"');
    expect(active[0]).toContain('aria-current="page"');
  });

  it("marks End users on each of its tabs", () => {
    const html = navFor(ADMIN, undefined, false, "settings/end-users/sso");
    const active = [...html.matchAll(/<a[^>]*data-active="true"[^>]*>/g)].map((m) => m[0]);
    expect(active).toHaveLength(1);
    expect(active[0]).toContain('href="/o/acme/s/spc_a/settings/end-users"');
  });
});
