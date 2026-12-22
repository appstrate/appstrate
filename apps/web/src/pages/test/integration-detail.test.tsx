// SPDX-License-Identifier: Apache-2.0

/**
 * An integration's Studio page is two reads: its content (the package detail), which answers from
 * any space where it is placed and the reader holds `integrations:read` (RBAC spec §6.8), and the
 * working space's view (`GET /api/integrations/{id}`), which only a space holding it answers. The
 * view is read once the content says the integration is placed here, never sent to fail.
 */

import { afterAll, describe, expect, it } from "bun:test";
import type { OrgPackageItemDetail } from "@appstrate/shared-types";
import { installSpaStorage } from "../../test/fake-storage.ts";

installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: false, addEventListener: () => {} }),
});
await import("sonner");
Object.defineProperty(globalThis, "document", {
  configurable: true,
  value: {
    documentElement: { classList: { add: () => {}, remove: () => {} } },
    querySelector: () => null,
  },
});
afterAll(() => {
  Reflect.deleteProperty(globalThis, "document");
});

const { Route, Routes } = await import("react-router");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { $api } = await import("../../api/client.ts");
const { ApiError } = await import("../../api/errors.ts");
const { scopeHeader } = await import("../../lib/scoping-headers.ts");
const { packageDetailQueryOptions } = await import("../../hooks/use-packages.ts");
const { IntegrationDetailPage } = await import("../integration-detail.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const ID = "@acme/mail";
const t = (key: string) => i18n.t(key, { ns: "agents" });

function integrationPackage(overrides: Partial<OrgPackageItemDetail> = {}): OrgPackageItemDetail {
  return {
    id: ID,
    source: "local",
    version: "1.0.0",
    name: "Courrier",
    description: "Lit et envoie le courrier.",
    icon: null,
    scope: "@acme",
    forked_from: null,
    created_by: null,
    createdAt: "2026-12-01T10:00:00Z",
    updatedAt: "2026-12-01T10:00:00Z",
    auto_installed: false,
    home_space_id: "spc_b",
    home_writable: false,
    home_deletable: false,
    home_shareable: false,
    space_ids: ["spc_b"],
    definition: "published",
    read_space_ids: ["spc_b"],
    content: null,
    dependents: [],
    ...overrides,
  };
}

function renderPage(pkg: OrgPackageItemDetail, spaces: readonly unknown[]) {
  const qc = memberSpaceClient(spaces);
  qc.setQueryData(
    packageDetailQueryOptions("integration", { orgId: "org_1", spaceId: "spc_a" }, ID).queryKey,
    pkg,
  );
  return renderInSpace(ROUTES, {
    spanning: false,
    queryClient: qc,
    rest: `integrations/${ID}`,
  });
}

const ROUTES = (
  <Routes>
    <Route path="/o/:org/s/:space/integrations/:scope/:name" element={<IntegrationDetailPage />} />
  </Routes>
);

describe("the integration page's reads", () => {
  it("draws the reduced page at once for an integration not placed here, the space's view unread", () => {
    // Placed in Studio only; the reader reads integrations in Atelier too.
    const html = renderPage(integrationPackage({ availability: null }), [
      testSpace("spc_a", ["integrations:read", "spaces:read"]),
      testSpace("spc_b", ["integrations:read", "spaces:read"]),
    ]);
    expect(html).toContain(t("detail.unplacedHere"));
    expect(html).toContain("Lit et envoie le courrier.");
  });

  it("refuses the space's view to a role that does not read integrations here", () => {
    // Placed in Atelier and Studio; `integrations:read` in Studio alone: the content answers,
    // Atelier's view is its role's to open.
    const html = renderPage(
      integrationPackage({ space_ids: ["spc_a", "spc_b"], read_space_ids: ["spc_b"] }),
      [testSpace("spc_a", ["spaces:read"]), testSpace("spc_b", ["integrations:read"])],
    );
    expect(html).toContain(i18n.t("common:access.denied"));
  });
});

describe("the usage across spaces", () => {
  it("says the package could not be read, rather than refuse the reader", () => {
    const qc = memberSpaceClient([
      testSpace("spc_a", ["integrations:read", "integrations:configure"]),
    ]);
    qc.setDefaultOptions({ queries: { retryOnMount: false } });
    const scope = { orgId: "org_1", spaceId: "spc_a" };
    qc.getQueryCache()
      .build(qc, { ...packageDetailQueryOptions("integration", scope, ID), retry: false })
      .setState({ status: "error", error: new ApiError("internal_error", "boom", 500) });
    qc.setQueryData(
      $api.queryOptions("get", "/api/integrations/{packageId}", {
        params: { path: { packageId: ID }, header: scopeHeader(scope) },
      }).queryKey,
      { active: true, auths: [], manifest: {}, tool_catalog: [], organization: {} },
    );
    const html = renderInSpace(ROUTES, {
      spanning: true,
      queryClient: qc,
      rest: `integrations/${ID}`,
      search: "#usage",
    });
    expect(html).toContain(i18n.t("common:error.generic"));
    expect(html).not.toContain('role="note"');
  });
});
