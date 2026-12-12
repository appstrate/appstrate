// SPDX-License-Identifier: Apache-2.0

/**
 * « Tous les espaces » on the surfaces of one resource and on the shell: the sidebar counts the
 * runs of every reached space, the integration header's « Activer » opens « Accès ».
 */

import { describe, expect, it } from "bun:test";
import type { ReactElement } from "react";
import { QueryClient } from "@tanstack/react-query";
import { SidebarProvider } from "@appstrate/ui/components/sidebar";
import { installSpaStorage } from "../../test/fake-storage.ts";

installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
});

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { NavOrg } = await import("../../components/nav-org.tsx");
const { IntegrationActivateButton } =
  await import("../../components/integration-detail/integration-activate-button.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const SPACES = [
  testSpace("spc_a", ["runs:read", "integrations:read", "integrations:install"], "Studio"),
  testSpace("spc_b", ["runs:read", "integrations:read", "integrations:install"], "Coffre"),
  testSpace("spc_c", ["runs:read", "integrations:read"], "Atelier"),
];

function renderIn(
  overview: boolean,
  node: ReactElement,
  seed: (queryClient: QueryClient) => void = () => {},
  /** Whether `node` sits in a page naming its read space (an integration's), not the shell. */
  readSpace = true,
) {
  const queryClient = memberSpaceClient(SPACES);
  seed(queryClient);
  const html = renderInSpace(<SidebarProvider>{node}</SidebarProvider>, {
    spanning: overview,
    queryClient,
    readSpace,
  });
  const asked = (root: string) =>
    queryClient
      .getQueryCache()
      .findAll({ queryKey: [root] })
      .filter((query) => (query.options as { enabled?: unknown }).enabled !== false)
      .map((query) => query.queryKey);
  return { html, asked };
}

describe("the sidebar's Runs entry", () => {
  it("counts unread and running runs of every space, spanning spaces, the runs page's own query", () => {
    const keys = renderIn(true, <NavOrg />, undefined, false).asked("paginated-runs");
    expect(keys.length).toBe(2);
    expect(keys.every((key) => key[1] === "org_1" && key[2] === "across-spaces")).toBe(true);
    // The unread count (`unread: true`) and the runs in flight (`status: pending,running`).
    expect(keys).toContainEqual([
      "paginated-runs",
      "org_1",
      "across-spaces",
      expect.objectContaining({ unread: true }),
    ]);
    expect(keys).toContainEqual([
      "paginated-runs",
      "org_1",
      "across-spaces",
      expect.objectContaining({ status: "pending,running" }),
    ]);
  });

  it("counts the working space's in one space", () => {
    const keys = renderIn(false, <NavOrg />, undefined, false).asked("paginated-runs");
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.every((key) => key[2] === "spc_a")).toBe(true);
  });
});

describe("an integration header's « Activer »", () => {
  const row = (activation: { spaceId: string; activate: string }[], active: string[] = []) => ({
    spaces: SPACES.map(({ id, name }) => ({ id, name })),
    packages: {
      agent: [],
      skill: [],
      integration: [
        {
          id: "@acme/crm",
          allowed_actions: [],
          placements: active.map((spaceId) => ({
            space_id: spaceId,
            via: "home",
            state: "active",
          })),
          activation: activation.map((cell) => ({ ...cell, deactivate: cell.activate })),
        },
      ],
    },
  });
  const seed = (library: ReturnType<typeof row>) => (qc: QueryClient) => {
    qc.setQueryData(
      ["get", "/api/library", { params: { header: { "X-Org-Id": "org_1" } } }],
      library,
    );
    qc.setQueryData(
      [
        "get",
        "/api/spaces/{id}/library",
        { params: { path: { id: "spc_a" }, header: { "X-Org-Id": "org_1" } } },
      ],
      library,
    );
  };
  const button = (overview: boolean, library: ReturnType<typeof row>, activeHere = false) =>
    renderIn(
      overview,
      <IntegrationActivateButton packageId="@acme/crm" activeHere={activeHere} />,
      seed(library),
    ).html;

  it("is not drawn in « Tous les espaces »: switching it on elsewhere is the catalogue's", () => {
    const eligible = row([
      { spaceId: "spc_a", activate: "allowed" },
      { spaceId: "spc_b", activate: "allowed" },
    ]);
    expect(button(true, eligible)).not.toContain("detail-activate-btn");
    // CONTROL: the same verdicts with a space selected, where it is off.
    expect(button(false, eligible)).toContain('data-testid="detail-activate-btn"');
  });

  it("switches the working space on in one space, and is gone once it is on", () => {
    const library = row([{ spaceId: "spc_a", activate: "allowed" }]);
    const off = button(false, library);
    expect(off).toContain('data-testid="detail-activate-btn"');
    expect(off).toContain(">Activer<");
    expect(button(false, library, true)).not.toContain("detail-activate-btn");
  });
});
