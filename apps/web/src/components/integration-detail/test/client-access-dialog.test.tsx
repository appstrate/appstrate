// SPDX-License-Identifier: Apache-2.0

/**
 * « Gérer l'accès » of an OAuth client, as its body renders (the modal is a portal): the editor it
 * hands the shared reach editor, the org's team spaces it lists (the caller's membership aside),
 * its integration's owner space as the locked row its section opens on, the skeleton while the
 * spaces load.
 */

import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { QueryClient } from "@tanstack/react-query";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import type { IntegrationClient } from "../../../hooks/use-integrations.ts";
import type { TestIdProps } from "../../../test/testid-walker.tsx";
import { integrationClient, type ClientOverrides } from "../../../test/integration-client.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { ClientAccessDialog, ClientAccessForm } = await import("../client-access-dialog.tsx");
const { useIntegrationHome } = await import("../use-integration-home.ts");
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
  integrationClient("icl_1", { client_id: "id.apps.example.com", ...over });

/**
 * The org's spaces; `listed` are the ones the caller's own listing carries, with their grants. The
 * integration is homed in `home`, or the platform's (`system`), homed nowhere; `unseenHome` keeps an
 * organization integration's home off the library row, as for a caller who cannot see it.
 */
function cache({
  orgOwner = true,
  system = false,
  unseenHome = false,
  home = HOME,
  library = ["spc_a", "spc_b", "spc_c", "spc_hidden"],
  listed = [
    // With a space selected `can` reads that space's set: the org permission rides on it.
    testSpace("spc_a", orgOwner ? ["org-integrations:configure"] : []),
    testSpace("spc_b", ["integrations:configure"]),
    testSpace("spc_c", []),
  ],
}: {
  orgOwner?: boolean;
  system?: boolean;
  unseenHome?: boolean;
  home?: string;
  library?: string[];
  listed?: ReturnType<typeof testSpace>[];
} = {}) {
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
        spaces: library.map((id) => ({ id, name: id, isDefault: id === "spc_a" })),
        packages: {
          agent: [],
          skill: [],
          integration: [
            {
              id: "@acme/gmail",
              type: "integration",
              source: system ? "system" : "local",
              home_space_id: system || unseenHome ? null : home,
            },
          ],
        },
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
  const integrationHome = useIntegrationHome("@acme/gmail");
  return (
    <ClientAccessForm
      packageId="@acme/gmail"
      client={row}
      orgDefault={false}
      integrationHome={integrationHome}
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

const OWNER = settingsFr["reach.owner"];
const PERSONAL_ROW = (id: string) => `oauth-client-access-personal-${id}`;
/** The reader's own personal space, homing the integration. */
const personalHome = () =>
  cache({
    home: "spc_me",
    library: ["spc_a", "spc_b", "spc_me"],
    listed: [
      testSpace("spc_a", ["org-integrations:configure"]),
      testSpace("spc_b", []),
      { ...testSpace("spc_me", []), personal: true },
    ],
  });

describe("ClientAccessForm", () => {
  it("lists every team space the org's map names under « Espaces choisis », members or not, the integration's home first, ticked and locked", () => {
    const chosen = client({ space_ids: ["spc_b"] });
    const html = page(chosen);
    for (const id of ["spc_b", "spc_c", "spc_hidden"]) expect(html).toContain(ROW(id));
    expect(html.indexOf(ROW(HOME))).toBeLessThan(html.indexOf(ROW("spc_b")));
    expect(html.indexOf(ROW(HOME))).toBeLessThan(html.indexOf(OWNER));
    expect(html.split(OWNER).length - 1).toBe(1);
    expect(rows(chosen).get(ROW(HOME))).toMatchObject({ checked: true, disabled: true });
  });

  it("stands on « {home} uniquement » with no team space chosen: the home's row alone", () => {
    const html = page(client());
    expect(html).toContain(ROW(HOME));
    expect(html).not.toContain(ROW("spc_b"));
    expect(rows(client()).get("oauth-client-access-team-icl_1-axis")?.value).toBe("own");
    expect(html).toContain(" uniquement");
  });

  it("draws a personal home as the locked row of the personal spaces, and no team row for it", () => {
    const html = page(client(), personalHome());
    expect(html).toContain(OWNER);
    expect(html).not.toContain(ROW("spc_me"));
    expect(rows(client(), personalHome()).get(PERSONAL_ROW("spc_me"))).toMatchObject({
      checked: true,
      disabled: true,
    });
  });

  it("lists every team space of a platform integration's client, which has no home, with no owner row", () => {
    const html = page(client(), cache({ system: true }));
    expect(html).toContain(ROW(HOME));
    expect(html).not.toContain(OWNER);
    const found = rows(client(), cache({ system: true }));
    expect(found.get(ROW(HOME))?.disabled).toBeFalsy();
    // No home to stand on: « Espaces choisis », nothing of its own to pick.
    expect(found.get("oauth-client-access-team-icl_1-axis")?.value).toBe("chosen");
    expect(found.has("oauth-client-access-team-icl_1-own")).toBe(false);
  });

  it("keeps the home out of the access when another team space is ticked", () => {
    const found = rows(client({ space_ids: ["spc_b"] }));
    (found.get(ROW("spc_c"))?.onCheckedChange as (v: boolean) => void)(true);
    expect(drafts).toEqual([access(["spc_b", "spc_c"])]);
  });

  it("keeps the home's row alone under « Toute l'organisation »", () => {
    const html = page(client({ all_team_spaces: true }));
    expect(html).toContain(OWNER);
    const found = rows(client({ all_team_spaces: true }));
    expect(found.get("oauth-client-access-team-icl_1-axis")?.value).toBe("all");
    expect(found.get(ROW(HOME))).toMatchObject({ checked: true, disabled: true });
    for (const id of ["spc_b", "spc_c", "spc_hidden"]) expect(found.has(ROW(id))).toBe(false);
  });

  it("leaves every team space to the integration's governor, with no grant asked there", () => {
    const found = rows(client({ space_ids: ["spc_c"] }), cache({ orgOwner: false }));
    expect(found.get(ROW("spc_c"))?.checked).toBe(true);
    for (const id of ["spc_b", "spc_c", "spc_hidden"]) {
      expect(found.get(ROW(id))?.disabled).toBeFalsy();
    }
  });

  it("holds a skeleton, not the empty sentence, while the spaces load", () => {
    const html = page(client(), cache({ library: [] }));
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain(settingsFr["reach.team.none"]);
  });

  it("names the client's own sentence for every team space, not the packages'", () => {
    const html = page(client({ all_team_spaces: true }));
    expect(html).toContain(settingsFr["integration.clients.accessDialog.allTeamsSummary"]);
  });

  it("leaves the axes to the org's integration administrators, and says so", () => {
    const html = page(client(), cache({ orgOwner: false }));
    expect(html).toContain(settingsFr["integration.clients.accessDialog.orgAxisNote"]);
    const found = rows(client(), cache({ orgOwner: false }));
    expect(found.get("oauth-client-access-personal")?.disabled).toBe(true);
    expect(found.get("oauth-client-access-team-icl_1-all")?.disabled).toBe(true);
    expect(found.get("oauth-client-access-team-icl_1-chosen")?.disabled).toBeFalsy();
    expect(rows(client()).get("oauth-client-access-personal")?.disabled).toBeFalsy();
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

  it("asks before an org default leaves « Toute l'organisation », though every team space stays chosen", async () => {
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

  it("holds the save, and says why, for a platform integration's client that would reach no space", () => {
    const system = cache({ system: true });
    const row = client({ space_ids: ["spc_b"] });
    const empty = rows(row, system, { draft: access([]) });
    expect(empty.get("oauth-client-access-save-icl_1")?.disabled).toBe(true);
    expect(empty.has("oauth-client-access-no-space-icl_1")).toBe(true);
    const chosen = rows(row, system, { draft: access(["spc_c"]) });
    expect(chosen.get("oauth-client-access-save-icl_1")?.disabled).toBe(false);
    expect(chosen.has("oauth-client-access-no-space-icl_1")).toBe(false);
    // A homed integration's empty access serves its home: nothing to hold.
    const homed = rows(row, cache(), { draft: access([]) });
    expect(homed.has("oauth-client-access-no-space-icl_1")).toBe(false);
  });

  it("holds nothing for an organization integration whose home the caller cannot see: it has one all the same", () => {
    const unseen = rows(client({ space_ids: ["spc_b"] }), cache({ unseenHome: true }), {
      draft: access([]),
    });
    expect(unseen.get("oauth-client-access-save-icl_1")?.disabled).toBe(false);
    expect(unseen.has("oauth-client-access-no-space-icl_1")).toBe(false);
    expect(page(client(), cache({ unseenHome: true }))).not.toContain(OWNER);
  });

  it("leaving a stored team axis ticks every team space it reached, keyed on what is stored", () => {
    const axis = client({ all_team_spaces: true });
    const found = rows(axis);
    (found.get("oauth-client-access-team-icl_1-axis")?.onValueChange as (v: string) => void)(
      "chosen",
    );
    expect(drafts).toEqual([access(["spc_b", "spc_c", "spc_hidden"])]);
  });

  it("names the owner in the description only where no row shows it: an unseen home", () => {
    const description = (over: Parameters<typeof cache>[0]) => {
      let said: unknown;
      function Probe() {
        said = ClientAccessDialog({
          packageId: "@acme/gmail",
          client: client(),
          orgDefault: false,
          onClose: () => {},
        }).props.description;
        return null;
      }
      renderInSpace(<Probe />, { queryClient: cache(over), overview: false, spaceId: HOME });
      return said;
    };
    const short = settingsFr["integration.clients.accessDialog.description"];
    expect(description({ system: true })).toBe(short);
    expect(description({})).toBe(short);
    // An unseen home is still a home: the clients serve it.
    expect(description({ unseenHome: true })).toBe(
      settingsFr["integration.clients.accessDialog.descriptionUnseenHome"],
    );
  });

  it("draws no owner row while the library loads: the list is a skeleton until it comes with it", () => {
    const html = page(client(), cache({ library: [] }));
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain(OWNER);
  });

  it("draws no owner row once the library failed", () => {
    const qc = cache({ library: [] });
    // Failed and not retrying: a mount would otherwise read the retry as loading again.
    qc.setDefaultOptions({ queries: { retryOnMount: false } });
    qc.getQueryCache()
      .build(qc, {
        queryKey: $api.queryOptions("get", "/api/library", { params: { header: HEADER } }).queryKey,
      })
      .setState({ status: "error", error: new Error("down"), fetchStatus: "idle" });
    const html = page(client(), qc);
    expect(html).not.toContain('aria-busy="true"');
    expect(html).not.toContain(OWNER);
  });

  it("draws no row for a home the reader cannot see", () => {
    const unseen = cache({ library: ["spc_b"], listed: [testSpace("spc_b", [])] });
    expect(page(client(), unseen)).not.toContain(OWNER);
  });
});

describe("AccessCell", () => {
  const row = {
    client: client({ space_ids: [] }),
    reachesHere: true,
    spaceChoice: false,
    orgDefault: false,
    defaultSpaceIds: [],
  };

  // The server never names the home among the chosen spaces: it is always reached.
  it("reads a client serving only its integration's home as such", () => {
    expect(render(<AccessCell row={row} homed />)).toContain(
      settingsFr["integration.clients.reach.homeOnly"],
    );
  });

  it("reads an empty access of a platform integration's client, which has no home, as no space", () => {
    const html = render(<AccessCell row={row} homed={false} />);
    expect(html).toContain(settingsFr["integration.clients.reach.none"]);
    expect(html).not.toContain(settingsFr["integration.clients.reach.homeOnly"]);
  });

  it("holds an empty access's place while whether the integration has a home is unknown", () => {
    const html = render(<AccessCell row={row} homed={undefined} />);
    expect(html).toContain("animate-pulse");
    expect(html).not.toContain(settingsFr["integration.clients.reach.homeOnly"]);
    expect(html).not.toContain(settingsFr["integration.clients.reach.none"]);
  });
});
