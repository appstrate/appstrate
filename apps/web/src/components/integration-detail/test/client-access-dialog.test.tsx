// SPDX-License-Identifier: Apache-2.0

/**
 * « Gérer l'accès » of an OAuth client, as its body renders (the modal is a portal): the editor it
 * hands the shared reach editor, the org's team spaces it lists (the caller's membership aside), the
 * locks read from what is stored, the skeleton while the spaces load.
 */

import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { QueryClient } from "@tanstack/react-query";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import type { IntegrationClient } from "../../../hooks/use-integrations.ts";
import type { TestIdProps } from "../../../test/testid-walker.tsx";
import { integrationClient, type ClientOverrides } from "../../../test/integration-client.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { ClientAccessForm } = await import("../client-access-dialog.tsx");
const { AccessCell } = await import("../client-cells.tsx");
const { ReachNarrowingConfirm } = await import("../../reach-narrowing-confirm.tsx");
const { render } = await import("../../../test/render.tsx");
const { useSetIntegrationOAuthClientAccess } = await import("../../../hooks/use-integrations.ts");
const { renderInSpace, testSpace } = await import("../../../test/space-context.ts");
const { elementsByTestId } = await import("../../../test/testid-walker.tsx");
const { $api, client: api } = await import("../../../api/client.ts");
const i18nModule = await import("../../../i18n.ts");
const settingsFr = (await import("../../../locales/fr/settings.json")).default;

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const HOME = "spc_a";
const HEADER = { "X-Org-Id": "org_1" };

const client = (over: ClientOverrides = {}) =>
  integrationClient("icl_1", { home_space_id: HOME, client_id: "id.apps.example.com", ...over });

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

type Draft = Parameters<typeof ClientAccessForm>[0]["draft"];
type Extra = { draft?: Draft; orgDefault?: boolean };
const drafts: Draft[] = [];

/** The form on `draft` (the stored access when absent); a draft change is recorded, not shown. */
function Harness({ client: row, draft, ...over }: { client: IntegrationClient } & Extra) {
  const setAccess = useSetIntegrationOAuthClientAccess();
  return (
    <ClientAccessForm
      packageId="@acme/gmail"
      client={row}
      orgDefault={false}
      draft={draft ?? row.access}
      onDraftChange={(next) => drafts.push(next)}
      setAccess={setAccess}
      onClose={() => {}}
      {...over}
    />
  );
}

const page = (row: IntegrationClient, qc = cache(), extra: Extra = {}) =>
  renderInSpace(<Harness client={row} {...extra} />, {
    queryClient: qc,
    overview: false,
    spaceId: HOME,
  });

function rows(row: IntegrationClient, qc = cache(), extra: Extra = {}) {
  const items = new Map<string, TestIdProps>();
  function Probe() {
    for (const [id, props] of elementsByTestId(<Harness client={row} {...extra} />))
      items.set(id, props);
    return null;
  }
  renderInSpace(<Probe />, { queryClient: qc, overview: false, spaceId: HOME });
  return items;
}

const puts: unknown[] = [];
const putSpy = spyOn(api, "PUT").mockImplementation(((_path: string, init: { body: unknown }) => {
  puts.push(init.body);
  return Promise.resolve({ data: {}, response: new Response() });
}) as never);
afterEach(() => {
  puts.length = 0;
  drafts.length = 0;
});
afterAll(() => putSpy.mockRestore());

/** Submits the form as the save button does, then lets the mutation start. */
async function submit(row: IntegrationClient, extra: Extra) {
  const form = rows(row, cache(), extra).get("oauth-client-access-form-icl_1");
  (form?.onSubmit as (event: { preventDefault: () => void }) => void)({ preventDefault() {} });
  await new Promise((resolve) => setTimeout(resolve, 0));
}
type Confirm = ReactElement<Parameters<typeof ReachNarrowingConfirm>[0]>;

/**
 * Submits the form during the render (a render-phase update: the form renders again with its gate's
 * state set) and returns the confirmation it then shows, read as an element, not through its portal.
 */
function submittedConfirm(row: IntegrationClient, extra: Extra): Confirm | null {
  let confirm: Confirm | null = null;
  let form: TestIdProps | undefined;
  const walk = (node: ReactNode): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!isValidElement<Record<string, unknown>>(node)) return;
    if (node.type === ReachNarrowingConfirm) {
      confirm = node as Confirm;
      return;
    }
    if (typeof node.type === "function") {
      return walk((node.type as (props: unknown) => ReactNode)(node.props));
    }
    if (node.props["data-testid"] === "oauth-client-access-form-icl_1") form = node.props;
    walk(node.props.children as ReactNode);
  };
  function Probe() {
    walk(<Harness client={row} {...extra} />);
    // Once: the render it causes draws the confirmation.
    if (!confirm) {
      (form?.onSubmit as (event: { preventDefault: () => void }) => void)({ preventDefault() {} });
    }
    return null;
  }
  renderInSpace(<Probe />, { queryClient: cache(), overview: false, spaceId: HOME });
  return confirm;
}

const access = (space_ids: string[], over: Partial<Draft> = {}): Draft => ({
  all_personal_spaces: false,
  all_team_spaces: false,
  space_ids,
  ...over,
});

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

  it("saves a wider access at once, as one normalised body", async () => {
    await submit(client({ space_ids: ["spc_b"] }), { draft: access(["spc_c", HOME, "spc_b"]) });
    expect(puts).toEqual([access(["spc_c", "spc_b"])]);
  });

  it("asks before a save that withdraws a space, naming it", async () => {
    const confirm = submittedConfirm(client({ space_ids: ["spc_b", "spc_c"] }), {
      draft: access(["spc_b"]),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(puts).toEqual([]);
    expect(confirm?.props.narrowing.teamSpaceIds.map(confirm.props.spaceName)).toEqual(["Coffre"]);
    // Everything the server does there is said: serving, schedules, pins, the spaces' default.
    expect(confirm?.props.consequence).toBe(
      settingsFr["integration.clients.accessDialog.narrowing"],
    );
    expect(confirm?.props.consequence).toMatch(/planifications.*épinglées.*par défaut/);
  });

  it("asks before an org default leaves « Tous les espaces d'équipe », though every team space stays ticked", async () => {
    const everywhere = client({ all_personal_spaces: true, all_team_spaces: true });
    const confirm = submittedConfirm(everywhere, {
      orgDefault: true,
      draft: access(["spc_b", "spc_c", "spc_hidden"], { all_personal_spaces: true }),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(puts).toEqual([]);
    expect(confirm?.props.note).toBe(settingsFr["integration.clients.accessDialog.defaultDrops"]);
    expect(confirm?.props.narrowing.teamSpaceIds).toEqual([]);
  });

  it("holds the save, and says why, while the locked org default would stop reaching every space", () => {
    const everywhere = client({ all_personal_spaces: true, all_team_spaces: true });
    const locked = { ...everywhere, default_in_use: true };
    const narrowed = { draft: access([], { all_team_spaces: true }) };
    const found = rows(locked, cache(), narrowed);
    expect(found.get("oauth-client-access-save-icl_1")?.disabled).toBe(true);
    expect(found.has("oauth-client-access-default-locked-icl_1")).toBe(true);
    expect(rows(locked, cache()).has("oauth-client-access-default-locked-icl_1")).toBe(false);
    // The same narrowing of a client no space defaults to saves, with no such note.
    const free = rows({ ...everywhere, default_in_use: false }, cache(), narrowed);
    expect(free.get("oauth-client-access-save-icl_1")?.disabled).toBe(false);
    expect(free.has("oauth-client-access-default-locked-icl_1")).toBe(false);
  });

  it("leaving a stored team axis ticks every team space it reached, keyed on what is stored", () => {
    const axis = client({ all_team_spaces: true });
    const found = rows(axis);
    (found.get("oauth-client-access-team-icl_1-axis")?.onValueChange as (v: string) => void)(
      "chosen",
    );
    expect(drafts).toEqual([access(["spc_b", "spc_c", "spc_hidden"])]);
  });

  it("opens on the owner, with no way to move it", () => {
    const html = page(client());
    expect(html).toContain('data-testid="audience-owner"');
    expect(html).not.toContain(settingsFr["audience.owner.change"]);
  });
});

describe("AccessCell", () => {
  // The server never names the home among the chosen spaces: it is always reached.
  it("reads a client serving only its home as such", () => {
    const row = {
      client: client({ space_ids: [] }),
      reachesHere: true,
      spaceChoice: false,
      orgDefault: false,
      defaultSpaceIds: [],
    };
    expect(render(<AccessCell row={row} />)).toContain(settingsFr["reach.summary.homeOnly"]);
  });
});
