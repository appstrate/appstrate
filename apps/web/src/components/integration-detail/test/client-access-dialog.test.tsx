// SPDX-License-Identifier: Apache-2.0

/**
 * « Gérer l'accès » of an OAuth client, as its body renders (the modal is a portal): the editor it
 * hands the shared reach editor, the org's team spaces it lists (the caller's membership aside), the
 * locks read from what is stored, the skeleton while the spaces load.
 */

import { describe, expect, it } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import type { IntegrationClient } from "../../../hooks/use-integrations.ts";
import type { TestIdProps } from "../../../test/testid-walker.tsx";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { ClientAccessForm } = await import("../client-access-dialog.tsx");
const { AccessCell } = await import("../client-cells.tsx");
const { render } = await import("../../../test/render.tsx");
const { useSetIntegrationOAuthClientAccess } = await import("../../../hooks/use-integrations.ts");
const { renderInSpace, testSpace } = await import("../../../test/space-context.ts");
const { elementsByTestId } = await import("../../../test/testid-walker.tsx");
const { $api } = await import("../../../api/client.ts");
const i18nModule = await import("../../../i18n.ts");
const settingsFr = (await import("../../../locales/fr/settings.json")).default;

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const HOME = "spc_a";
const HEADER = { "X-Org-Id": "org_1" };

const client = (over: Partial<IntegrationClient> = {}): IntegrationClient => ({
  client_ref: "icl_1",
  home_space_id: HOME,
  all_personal_spaces: false,
  all_team_spaces: false,
  space_ids: [],
  actions: { edit: true, delete: true, manage_access: true },
  client_id: "id.apps.example.com",
  client_id_fingerprint: null,
  last_refresh_error: null,
  last_refresh_error_at: null,
  auto_provisioned: false,
  has_client_secret: true,
  token_endpoint_auth_method: null,
  redirect_uri: null,
  system_client_ref: null,
  available: true,
  connection_count: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

/** The org's spaces; `listed` are the ones the caller's own listing carries, with their grants. */
function cache({
  orgOwner = true,
  library = ["spc_a", "spc_b", "spc_c", "spc_hidden"],
  listed = [
    // With a space selected `can` reads that space's set: the org permission rides on it.
    testSpace("spc_a", orgOwner ? ["org-integrations:configure"] : []),
    testSpace("spc_b", ["integrations:configure"]),
    testSpace("spc_c", []),
  ],
}: { orgOwner?: boolean; library?: string[]; listed?: ReturnType<typeof testSpace>[] } = {}) {
  const qc = new QueryClient();
  qc.setQueryData(
    ["orgs"],
    [
      {
        id: "org_1",
        name: "Acme",
        slug: "acme",
        role: "admin",
        permissions: orgOwner ? ["org-integrations:configure"] : [],
      },
    ],
  );
  qc.setQueryData(
    $api.queryOptions("get", "/api/spaces", { params: { header: HEADER } }).queryKey,
    {
      object: "list",
      hasMore: false,
      data: listed,
    },
  );
  if (library.length > 0)
    qc.setQueryData(
      $api.queryOptions("get", "/api/library", { params: { header: HEADER } }).queryKey,
      {
        spaces: library.map((id) => ({ id, name: id })),
        packages: { agent: [], skill: [], integration: [] },
      },
    );
  return qc;
}

function Harness({ client: row }: { client: IntegrationClient }) {
  const setAccess = useSetIntegrationOAuthClientAccess();
  return (
    <ClientAccessForm
      packageId="@acme/gmail"
      client={row}
      orgDefaultLocked={false}
      setAccess={setAccess}
      onClose={() => {}}
    />
  );
}

const page = (row: IntegrationClient, qc = cache()) =>
  renderInSpace(<Harness client={row} />, { queryClient: qc, overview: false, spaceId: HOME });

function rows(row: IntegrationClient, qc = cache()) {
  const items = new Map<string, TestIdProps>();
  function Probe() {
    for (const [id, props] of elementsByTestId(<Harness client={row} />)) items.set(id, props);
    return null;
  }
  renderInSpace(<Probe />, { queryClient: qc, overview: false, spaceId: HOME });
  return items;
}

const ROW = (id: string) => `oauth-client-access-team-icl_1-${id}`;

describe("ClientAccessForm", () => {
  it("lists every team space the org's map names beside the home, members or not", () => {
    const html = page(client());
    for (const id of ["spc_b", "spc_c", "spc_hidden"]) expect(html).toContain(ROW(id));
    expect(html).not.toContain(ROW(HOME));
  });

  it("locks a space the caller cannot configure, from what is stored: unticked or not, a served space stays free", () => {
    const found = rows(client({ space_ids: ["spc_c"] }));
    // spc_c is served though the caller has no grant there: the governor may remove it.
    expect(found.get(ROW("spc_c"))?.disabled).toBeFalsy();
    expect(found.get(ROW("spc_c"))?.checked).toBe(true);
    // Not served, no grant: locked. With a grant: free.
    expect(found.get(ROW("spc_hidden"))?.disabled).toBe(true);
    expect(found.get(ROW("spc_b"))?.disabled).toBeFalsy();
  });

  it("holds a skeleton, not the empty sentence, while the spaces load", () => {
    const html = page(client(), cache({ library: [] }));
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain(settingsFr["reach.team.none"]);
  });

  it("names the client's own sentence for every team space, not the packages'", () => {
    const html = page(client({ all_team_spaces: true }));
    expect(html).toContain(settingsFr["integration.clients.accessDialog.allTeamsSummary"]);
    expect(html).not.toContain("oauth-client-access-team-icl_1-spc_b");
  });

  it("leaves the axes to the org's integration administrators, and says so", () => {
    const html = page(client(), cache({ orgOwner: false }));
    expect(html).toContain(settingsFr["integration.clients.accessDialog.orgAxisNote"]);
    expect(html).toContain(ROW("spc_b"));
    const found = rows(client(), cache({ orgOwner: false }));
    expect(found.get("oauth-client-access-personal")?.disabled).toBe(true);
    expect(found.get("oauth-client-access-team-icl_1-axis")).toBeUndefined();
    expect(rows(client()).get("oauth-client-access-personal")?.disabled).toBeFalsy();
  });

  it("unlocks every space for the org administrator once an organization axis is in play", () => {
    // spc_hidden: not served, no grant: locked until the personal axis is open to every space.
    expect(rows(client()).get(ROW("spc_hidden"))?.disabled).toBe(true);
    expect(
      rows(client({ all_personal_spaces: true })).get(ROW("spc_hidden"))?.disabled,
    ).toBeFalsy();
    // Without the organization permission the axis opens nothing.
    const found = rows(client({ all_personal_spaces: true }), cache({ orgOwner: false }));
    expect(found.get(ROW("spc_hidden"))?.disabled).toBe(true);
  });

  it("offers nothing to save until something changes", () => {
    const found = rows(client());
    expect(found.get("oauth-client-access-save-icl_1")?.disabled).toBe(true);
  });
});

describe("AccessCell", () => {
  it("sums the client's reach with its home aside: serving only its home reads as such", () => {
    const row = {
      client: client({ space_ids: [HOME] }),
      reachesHere: true,
      spaceChoice: false,
      orgDefault: false,
      defaultSpaceIds: [],
    };
    expect(render(<AccessCell row={row} />)).toContain(settingsFr["reach.summary.homeOnly"]);
  });
});
