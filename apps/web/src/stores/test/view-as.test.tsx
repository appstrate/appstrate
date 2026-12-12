// SPDX-License-Identifier: Apache-2.0

/**
 * The role preview's client half, end to end: what the store persists, what
 * the transport puts on the wire, what entering and leaving do to the cache,
 * when a refusal ends the preview, and what the banner says.
 *
 * The properties worth pinning are the ones a reviewer cannot check by
 * reading: the header grammar has to match the server's parser exactly, the
 * persona must be silent in every organization but its own, the cache reset
 * must spare the one query the org gate blocks on, and the exit path must fire
 * on a refused PERSONA without firing on a denial the persona correctly earned.
 */

import { describe, it, expect, beforeEach, spyOn } from "bun:test";
// Type-only: erased at compile time, so it does not pull the store in before
// the fake storage below is installed.
import type { ViewAsPersona } from "../view-as-store.ts";
import type { ReactElement } from "react";
import { QueryClient } from "@tanstack/react-query";
import type { components } from "../../api/client.ts";
import { installFakeStorage } from "../../test/fake-storage.ts";

/** Installed before the dynamic imports below: the stores read it at module init. */
const fakeStorage = installFakeStorage({ location: { pathname: "/" } });

const {
  viewAsStore,
  enterViewAs,
  exitViewAs,
  getViewAsHeader,
  personaInit,
  readStoredPreview,
  takeViewAsStopped,
  toViewAsPersona,
  viewAsHeaderFor,
} = await import("../view-as-store.ts");
const { LOCAL_STORAGE_KEYS, storageKey } = await import("@appstrate/ui/local-storage");
const STORAGE_KEY = storageKey(LOCAL_STORAGE_KEYS.viewAs);
const { orgKeys } = await import("../../lib/query-keys.ts");
const { learnOrgSlugs, orgSlugStore } = await import("../../lib/request-scope.ts");
const { queryClient } = await import("../../lib/query-client.ts");
const { $api } = await import("../../api/client.ts");
const { addressScopingHeaders, buildScopingHeaders } = await import("../../lib/scoping-headers.ts");
const { endPreviewIfRefused, noteViewAsRefusal, viewAsRefusalCode } =
  await import("../../lib/view-as-refusal.ts");
const { ApiError } = await import("../../api/errors.ts");
const { ViewAsBanner } = await import("../../components/view-as-banner.tsx");
const { SettingsFrame } = await import("../../pages/settings/layout.tsx");
const { render } = await import("../../test/render.tsx");
const { default: i18n, i18nReady } = await import("../../i18n.ts");

// The banner assertions read French copy: pin it rather than inherit a neighbour's language.
await i18nReady;
await i18n.changeLanguage("fr");

const PERSONA: ViewAsPersona = {
  orgId: "org_a",
  orgRole: "member",
  space: {
    spaceId: "spc_1",
    role: "preset:viewer",
    roleLabel: "Lecteur",
    spaceName: "Marketing",
  },
};

type Organization = components["schemas"]["Organization"];

/** `GET /api/orgs` as the server answers it FOR the persona — its permissions. */
const ORGS_AS_PERSONA: Organization[] = [
  {
    id: "org_a",
    name: "Acme",
    slug: "acme",
    icon: null,
    color: null,
    role: "member",
    permissions: ["org:read"],
    createdAt: "2026-01-01T00:00:00Z",
    deleting_at: null,
  },
];

/**
 * The scope of a request is the address the tab shows (`currentRequestScope`): `acme` is `org_a`,
 * `other` is `org_b`.
 */
function showing(pathname: string) {
  Object.defineProperty(globalThis.window, "location", {
    configurable: true,
    value: { pathname },
  });
}

beforeEach(() => {
  fakeStorage.clear();
  viewAsStore.setState({ persona: null, stoppedReason: null, returnSpaceId: null });
  learnOrgSlugs([
    { id: "org_a", slug: "acme" },
    { id: "org_b", slug: "other" },
  ]);
  showing("/o/acme/s/spc_1/agents");
  queryClient.removeQueries({ queryKey: orgKeys.all });
});

describe("view-as store", () => {
  it("serializes the header in the grammar the server parses", () => {
    enterViewAs(PERSONA, ORGS_AS_PERSONA);
    expect(getViewAsHeader()).toBe("org_role=member; space=spc_1; role=preset:viewer");
  });

  it("omits the space pair when the persona names no space", () => {
    enterViewAs({ orgId: "org_a", orgRole: "guest", space: null }, ORGS_AS_PERSONA);
    expect(getViewAsHeader()).toBe("org_role=guest");
  });

  it("stays silent in every organization but its own", () => {
    enterViewAs(PERSONA, ORGS_AS_PERSONA);
    showing("/o/other/s/spc_1/agents");
    expect(getViewAsHeader()).toBeNull();
    expect(buildScopingHeaders()["X-View-As"]).toBeUndefined();
  });

  // The Account frame is the reader's own: no persona header there (`/api/me/*` would answer
  // `400 invalid_view_as`, the request naming no organization), and the preview is still on back
  // in the organization.
  it("is silent in the Account frame, and on again back in the organization", () => {
    enterViewAs(PERSONA, ORGS_AS_PERSONA);
    const serialized = getViewAsHeader();
    showing("/account/connections");
    expect(getViewAsHeader()).toBeNull();
    expect(addressScopingHeaders("GET")).toEqual({});
    // A callback built on the page left (a stale reactive value) carries none either.
    expect(buildScopingHeaders(serialized)).toEqual({});
    // A read that names the previewed organization itself is still the reader's own there.
    expect(viewAsHeaderFor("org_a")).toBeNull();
    expect(viewAsStore.getState().persona).toEqual(PERSONA);
    showing("/o/acme/settings/general");
    expect(getViewAsHeader()).toBe(serialized);
  });

  it("follows the organization a request names: never toward another one", () => {
    enterViewAs(PERSONA, ORGS_AS_PERSONA);
    const serialized = getViewAsHeader();
    expect(viewAsHeaderFor("org_a")).toBe(serialized);
    expect(viewAsHeaderFor("org_b")).toBeNull();
    expect(viewAsHeaderFor(null)).toBeNull();
    // On the other organization's page, a stale persona from the previewed one is not sent.
    showing("/o/other/s/spc_1/agents");
    expect(buildScopingHeaders(serialized)["X-View-As"]).toBeUndefined();
  });

  it("keys a read of the account's own list apart under a preview", () => {
    enterViewAs(PERSONA, ORGS_AS_PERSONA);
    const key = (init: ReturnType<typeof personaInit>) =>
      $api.queryOptions("get", "/api/me/connections", init).queryKey;
    const account = key(personaInit(null, viewAsHeaderFor(null)));
    const previewed = key(personaInit("org_a", viewAsHeaderFor("org_a")));
    expect(account).toEqual(["get", "/api/me/connections", {}]);
    expect(previewed).not.toEqual(account);
    expect(personaInit("org_a", null)).toEqual({});
  });

  it("rides on the scoping headers for the previewed organization", () => {
    enterViewAs(PERSONA, ORGS_AS_PERSONA);
    expect(buildScopingHeaders()).toMatchObject({
      "X-Org-Id": "org_a",
      "X-View-As": "org_role=member; space=spc_1; role=preset:viewer",
    });
  });

  it("persists the persona and drops it on exit", () => {
    enterViewAs(PERSONA, ORGS_AS_PERSONA);
    expect(JSON.parse(fakeStorage.getItem(STORAGE_KEY)!)).toEqual({
      ...PERSONA,
      returnSpaceId: null,
    });
    exitViewAs();
    expect(fakeStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(getViewAsHeader()).toBeNull();
  });
});

describe("way back", () => {
  it("restores the paired persona and return space after reload", () => {
    enterViewAs(PERSONA, ORGS_AS_PERSONA, "spc_home");
    viewAsStore.setState(readStoredPreview());
    expect(viewAsStore.getState().persona).toEqual(PERSONA);
    expect(exitViewAs()).toBe("spc_home");
    expect(readStoredPreview().persona).toBeNull();
  });

  it("ends an incomplete saved preview and reports it once on reload", () => {
    fakeStorage.setItem(STORAGE_KEY, JSON.stringify(PERSONA));
    viewAsStore.setState(readStoredPreview());
    expect(getViewAsHeader()).toBeNull();
    expect(takeViewAsStopped()).toBe("invalid_view_as");
    expect(fakeStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(readStoredPreview().stoppedReason).toBeNull();
  });

  it("hands the space the preview moved the admin out of to the exit", () => {
    enterViewAs(PERSONA, ORGS_AS_PERSONA, "spc_home");
    expect(exitViewAs()).toBe("spc_home");
    // Answered once: a second exit has nowhere to take anyone.
    expect(exitViewAs()).toBeNull();
  });

  it("keeps the first preview's way back when another replaces it", () => {
    enterViewAs(PERSONA, ORGS_AS_PERSONA, "spc_home");
    enterViewAs({ orgId: "org_a", orgRole: "guest", space: null }, ORGS_AS_PERSONA, "spc_1");
    expect(exitViewAs()).toBe("spc_home");
  });

  it("has none when the preview did not move the admin", () => {
    enterViewAs(PERSONA, ORGS_AS_PERSONA);
    expect(exitViewAs()).toBeNull();
  });
});

describe("hydration", () => {
  it("reads a persisted persona back — this is what a reload resumes from", () => {
    fakeStorage.setItem(STORAGE_KEY, JSON.stringify({ ...PERSONA, returnSpaceId: null }));
    expect(readStoredPreview().persona).toEqual(PERSONA);
  });

  it("drops a stored value that no longer parses rather than sending it", () => {
    // A hand-edited or stale entry would otherwise become a malformed
    // `X-View-As` on every single request.
    fakeStorage.setItem(STORAGE_KEY, JSON.stringify({ orgId: "org_a", orgRole: "owner" }));
    expect(readStoredPreview().persona).toBeNull();
    fakeStorage.setItem(STORAGE_KEY, "{not json");
    expect(readStoredPreview().stoppedReason).toBe("invalid_view_as");
    expect(fakeStorage.getItem(STORAGE_KEY)).toBeNull();
  });
});

describe("cache reset", () => {
  function spyCache() {
    return {
      remove: spyOn(queryClient, "removeQueries").mockImplementation(() => {}),
      invalidate: spyOn(queryClient, "invalidateQueries").mockImplementation(() =>
        Promise.resolve(),
      ),
    };
  }

  /** The org list is what `OrgGate` blocks on AND what carries the persona's own permissions. */
  function assertOrgListSpared(remove: ReturnType<typeof spyCache>["remove"]) {
    const [{ predicate }] = remove.mock.calls[0] as [
      { predicate: (q: { queryKey: readonly unknown[] }) => boolean },
    ];
    expect(predicate({ queryKey: ["orgs"] })).toBe(false);
    expect(predicate({ queryKey: ["get", "/api/spaces"] })).toBe(true);
  }

  it("empties the scoped cache on entry", () => {
    const { remove, invalidate } = spyCache();
    try {
      enterViewAs(PERSONA, ORGS_AS_PERSONA);
      expect(remove).toHaveBeenCalledTimes(1);
      // The org list is HANDED to the store, so entering never waits on — nor
      // gambles on — a refetch of it.
      expect(invalidate).not.toHaveBeenCalled();
      assertOrgListSpared(remove);
    } finally {
      remove.mockRestore();
      invalidate.mockRestore();
    }
  });

  it("empties it again on exit and re-asks for the caller's own org row", () => {
    enterViewAs(PERSONA, ORGS_AS_PERSONA);
    const { remove, invalidate } = spyCache();
    try {
      exitViewAs();
      expect(remove).toHaveBeenCalledTimes(1);
      // Invalidated, not just refetched: a refetch that fails would otherwise
      // leave the persona's reduced row serving the caller for good.
      expect(invalidate).toHaveBeenCalledTimes(1);
      expect(invalidate.mock.calls[0]?.[0]).toEqual({ queryKey: ["orgs"] });
      assertOrgListSpared(remove);
    } finally {
      remove.mockRestore();
      invalidate.mockRestore();
    }
  });

  it("does nothing when there is no preview to leave", () => {
    const { remove, invalidate } = spyCache();
    try {
      exitViewAs();
      expect(remove).not.toHaveBeenCalled();
      expect(invalidate).not.toHaveBeenCalled();
    } finally {
      remove.mockRestore();
      invalidate.mockRestore();
    }
  });

  it("publishes the persona's own org row in the same tick as the persona", () => {
    // #1322: React Query serves the previous value for the whole of a
    // background refetch — and forever if it fails — so committing the persona
    // without its org row leaves `usePermissions` on the previewer's
    // permissions, every org-level admin entry in the menu under a "Lecteur"
    // banner.
    queryClient.setQueryData(orgKeys.all, [
      { ...ORGS_AS_PERSONA[0]!, role: "owner", permissions: ["org:read", "webhooks:read"] },
    ]);
    enterViewAs(PERSONA, ORGS_AS_PERSONA);
    expect(queryClient.getQueryData<Organization[]>(orgKeys.all)).toEqual(ORGS_AS_PERSONA);
  });

  it("drops a listing from the previous authority instead of letting it land on that row", async () => {
    // #1368: seeding cancels nothing, and `["orgs"]` is the query the reset
    // spares, so an `/api/orgs` still in flight for the PREVIEWER resolves
    // after the seed and puts their permissions back under the persona's
    // banner. `exitViewAs` starts exactly such a refetch, so re-entering a
    // preview while it is open is enough to reach this — no boot race needed.
    const previewerListing = Promise.withResolvers<Organization[]>();
    // Cancelling rejects the caller, which is the point: that answer is stale.
    const inFlight = queryClient
      .fetchQuery({ queryKey: orgKeys.all, queryFn: () => previewerListing.promise })
      .catch(() => undefined);
    await Bun.sleep(0);
    expect(queryClient.getQueryState(orgKeys.all)?.fetchStatus).toBe("fetching");

    enterViewAs(PERSONA, ORGS_AS_PERSONA);
    previewerListing.resolve([
      { ...ORGS_AS_PERSONA[0]!, role: "owner", permissions: ["org:read", "webhooks:read"] },
    ]);
    await inFlight;
    await Bun.sleep(0);

    expect(queryClient.getQueryData<Organization[]>(orgKeys.all)).toEqual(ORGS_AS_PERSONA);
  });
});

function refusal(status: number, code: string): Response {
  return new Response(JSON.stringify({ code, detail: `refused: ${code}` }), { status });
}

const previewedRequest = () => new Headers({ "X-View-As": "org_role=member" });

describe("exit on refusal", () => {
  it("drops the persona and keeps the code when the server refuses it", async () => {
    enterViewAs(PERSONA, ORGS_AS_PERSONA);
    await noteViewAsRefusal(previewedRequest(), refusal(404, "view_as_not_found"));
    expect(viewAsStore.getState().persona).toBeNull();
    // Held for the first mounted frame to say: the refusal lands on the boot
    // org list, before Sonner's `<Toaster/>` can hear a toast.
    expect(viewAsStore.getState().stoppedReason).toBe("view_as_not_found");
  });

  it("keeps the preview on a 404 the previewed role earned", async () => {
    enterViewAs(PERSONA, ORGS_AS_PERSONA);
    await noteViewAsRefusal(previewedRequest(), refusal(404, "not_found"));
    expect(viewAsStore.getState().persona).toEqual(PERSONA);
  });

  it("keeps the preview on an unrelated denial", async () => {
    enterViewAs(PERSONA, ORGS_AS_PERSONA);
    await noteViewAsRefusal(previewedRequest(), refusal(403, "forbidden"));
    expect(viewAsStore.getState().persona).toEqual(PERSONA);
  });

  it("ignores a failure on a request that carried no persona", async () => {
    enterViewAs(PERSONA, ORGS_AS_PERSONA);
    await noteViewAsRefusal(new Headers(), refusal(403, "view_as_forbidden"));
    expect(viewAsStore.getState().persona).toEqual(PERSONA);
  });

  // The SSE routes carry the persona as a QUERY parameter, so their reader
  // takes the header-less door. Its answer is what stops the reconnect loop —
  // a refused preview retried forever is an idle tab hammering a wall.
  it("reports a refused persona to the caller that must stop retrying", async () => {
    enterViewAs(PERSONA, ORGS_AS_PERSONA);
    expect(await endPreviewIfRefused(refusal(403, "view_as_forbidden"))).toBe(true);
    expect(viewAsStore.getState().persona).toBeNull();
  });

  it("reports a transient failure as no refusal, so the caller keeps retrying", async () => {
    enterViewAs(PERSONA, ORGS_AS_PERSONA);
    expect(await endPreviewIfRefused(new Response("gateway down", { status: 502 }))).toBe(false);
    expect(viewAsStore.getState().persona).toEqual(PERSONA);
  });

  it("reports nothing when no preview is running", async () => {
    expect(await endPreviewIfRefused(refusal(403, "view_as_forbidden"))).toBe(false);
  });

  it("ends the preview on every code that means the persona was refused", async () => {
    for (const code of [
      "invalid_view_as",
      "view_as_unsupported",
      "view_as_forbidden",
      "view_as_not_found",
    ]) {
      enterViewAs(PERSONA, ORGS_AS_PERSONA);
      expect(await endPreviewIfRefused(refusal(403, code))).toBe(true);
      expect(viewAsStore.getState().persona).toBeNull();
    }
  });

  it("keeps the preview when the failure carries no code at all", async () => {
    enterViewAs(PERSONA, ORGS_AS_PERSONA);
    expect(await endPreviewIfRefused(new Response("{}", { status: 403 }))).toBe(false);
    expect(viewAsStore.getState().persona).toEqual(PERSONA);
  });
});

/**
 * Entering has no response to read — the org listing THROWS — so the dialog
 * names the refusal off the thrown error instead. Three of the four codes are
 * permanent, and "try again" is a lie for all three.
 */
describe("naming a refused entry", () => {
  it("names every code the server refuses the persona with, and has copy for each", () => {
    for (const code of [
      "invalid_view_as",
      "view_as_unsupported",
      "view_as_forbidden",
      "view_as_not_found",
    ]) {
      expect(viewAsRefusalCode(new ApiError(code, "refused", 403))).toBe(code);
      const key = `viewAs.stopped.${code}`;
      expect(i18n.t(key, { ns: "common" })).not.toBe(key);
    }
  });

  it("names nothing for a denial the persona earned, nor for a transport failure", () => {
    expect(viewAsRefusalCode(new ApiError("forbidden", "denied", 403))).toBeNull();
    expect(viewAsRefusalCode(new TypeError("fetch failed"))).toBeNull();
  });
});

describe("leaving on purpose", () => {
  it("replaces a running preview rather than stacking a second one", () => {
    // The entry dialog stays reachable under a preview, so submitting again is
    // a replacement — no `exitViewAs()` dance at the call site.
    enterViewAs(PERSONA, ORGS_AS_PERSONA);
    enterViewAs(toViewAsPersona("org_a", "guest", undefined, undefined), ORGS_AS_PERSONA);
    expect(viewAsStore.getState().persona).toEqual({
      orgId: "org_a",
      orgRole: "guest",
      space: null,
    });
    expect(getViewAsHeader()).toBe("org_role=guest");
  });

  it("leaves no reason behind when the user simply quits", () => {
    enterViewAs(PERSONA, ORGS_AS_PERSONA);
    exitViewAs();
    expect(viewAsStore.getState().stoppedReason).toBeNull();
  });

  it("hands the reason out exactly once", () => {
    // StrictMode runs the effect that shows it twice; the second take must be
    // empty or the user sees the same toast twice.
    enterViewAs(PERSONA, ORGS_AS_PERSONA);
    exitViewAs("view_as_forbidden");
    expect(takeViewAsStopped()).toBe("view_as_forbidden");
    expect(takeViewAsStopped()).toBeNull();
  });
});

type SpaceObject = components["schemas"]["SpaceObject"];

/** A space as `GET /api/spaces` lists it — answered AS the persona once one runs. */
function listedSpace(
  overrides: Partial<SpaceObject> & Pick<SpaceObject, "id" | "name">,
): SpaceObject {
  return {
    object: "space",
    shows_studio: true,
    orgId: "org_a",
    icon: null,
    color: null,
    isDefault: false,
    settings: {},
    visibility: "open",
    default_role: "operator",
    credential_proxy_open: true,
    personal: false,
    access: "member",
    role: { preset_role: "operator", name: "operator" },
    permissions: [],
    created_by: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

/** SSR reads Zustand's hydration snapshot, not its live state. */
function renderBanner(
  persona: ViewAsPersona | null,
  orgId: string,
  here: { spaceId: string; spaces: SpaceObject[] } = { spaceId: "spc_1", spaces: [] },
  node: ReactElement = <ViewAsBanner />,
  path = `/o/acme/s/${here.spaceId}/dashboard`,
): string {
  const viewAsSnapshot = spyOn(viewAsStore, "getInitialState").mockReturnValue({
    ...viewAsStore.getInitialState(),
    persona,
  });
  const orgSnapshot = spyOn(orgSlugStore, "getInitialState").mockReturnValue({
    ids: { acme: orgId },
  });
  const client = new QueryClient();
  client.setQueryData(
    $api.queryOptions("get", "/api/spaces", { params: { header: { "X-Org-Id": orgId } } }).queryKey,
    { object: "list", data: here.spaces, hasMore: false },
  );
  try {
    return render(node, {
      queryClient: client,
      initialEntries: [path],
    });
  } finally {
    viewAsSnapshot.mockRestore();
    orgSnapshot.mockRestore();
  }
}

describe("banner", () => {
  it("names the role, the space role and the space, with an exit", () => {
    const html = renderBanner(PERSONA, "org_a");
    expect(html).toContain("Aperçu avec le rôle");
    expect(html).toContain("Membre");
    expect(html).toContain("Lecteur");
    expect(html).toContain("dans l'espace <strong");
    expect(html).toContain("Marketing");
    expect(html).toContain("Quitter");
  });

  it("names only the organization role when the persona has no space", () => {
    const html = renderBanner({ orgId: "org_a", orgRole: "guest", space: null }, "org_a");
    expect(html).toContain("Invité");
    expect(html).not.toContain("Marketing");
  });

  it("names the role the persona holds in another open space, when the user is there", () => {
    const spaces = [
      listedSpace({
        id: "spc_1",
        name: "Marketing",
        role: { preset_role: "viewer", name: "viewer" },
      }),
      listedSpace({ id: "spc_2", name: "Ventes" }),
    ];
    const elsewhere = renderBanner(PERSONA, "org_a", { spaceId: "spc_2", spaces });
    expect(elsewhere).toContain("Ventes");
    expect(elsewhere).toContain("Opérateur");
    expect(elsewhere).toContain("que cet espace donne à tout membre de l'organisation");
    // Where the user is comes first: the persona's space role is not the news there.
    expect(elsewhere).not.toContain("Lecteur");

    // In the persona's own space the assignment already says it all.
    const home = renderBanner(PERSONA, "org_a", { spaceId: "spc_1", spaces });
    expect(home).not.toContain("tout membre de l'organisation");
    expect(home).not.toContain("Opérateur");
  });

  it("names the default role of the space an organization-only persona stands in", () => {
    const spaces = [listedSpace({ id: "spc_2", name: "Ventes" })];
    const html = renderBanner({ orgId: "org_a", orgRole: "member", space: null }, "org_a", {
      spaceId: "spc_2",
      spaces,
    });
    expect(html).toContain("Ventes");
    expect(html).toContain("Opérateur");
  });

  it("says a persona with no space to enter has access to none", () => {
    const guest = { orgId: "org_a", orgRole: "guest", space: null } as const;
    expect(renderBanner(guest, "org_a", { spaceId: "spc_9", spaces: [] })).toContain(
      "Ce rôle n'a accès à aucun espace.",
    );
    // A closed space is listed but cannot be entered: still no space to stand in.
    const closed = listedSpace({ id: "spc_3", name: "Direction", access: "none", role: null });
    expect(renderBanner(guest, "org_a", { spaceId: "spc_9", spaces: [closed] })).toContain(
      "aucun espace",
    );
    // Not said while a space is there to stand in.
    const open = listedSpace({ id: "spc_2", name: "Ventes" });
    expect(renderBanner(PERSONA, "org_a", { spaceId: "spc_2", spaces: [open] })).not.toContain(
      "aucun espace",
    );
  });

  // A persona restricts the caller without replacing them, so every capability
  // gated on identity — own runs, own files, own connections — survives the
  // preview. The banner is the one place that boundary is stated.
  it("states that what the previewer created stays visible, whatever the persona", () => {
    const withSpace = renderBanner(PERSONA, "org_a");
    expect(withSpace).toContain("montre encore ce que vous avez créé");

    const orgOnly = renderBanner({ orgId: "org_a", orgRole: "guest", space: null }, "org_a");
    expect(orgOnly).toContain("montre encore ce que vous avez créé");
  });

  it("renders nothing outside the previewed organization", () => {
    expect(renderBanner(PERSONA, "org_b")).toBe("");
  });

  it("renders nothing with no persona", () => {
    expect(renderBanner(null, "org_a")).toBe("");
  });

  // The Organization frame names the organization too: a preview acts there as well.
  it("shows in the Organization frame, and not in the Account frame, which names none", () => {
    const frame = (
      <SettingsFrame
        scopes={["organization"]}
        identity={{ tile: { seed: "org_1", label: "Acme", icon: null, color: null }, name: "Acme" }}
        listTitle="Réglages"
        returnTo="/"
        wide
      />
    );
    const space = { spaceId: "spc_1", spaces: [] };
    expect(renderBanner(PERSONA, "org_a", space, frame, "/o/acme/settings/general")).toContain(
      'data-testid="view-as-banner"',
    );
    expect(renderBanner(PERSONA, "org_a", space, frame, "/account/profile")).not.toContain(
      'data-testid="view-as-banner"',
    );
  });
});
