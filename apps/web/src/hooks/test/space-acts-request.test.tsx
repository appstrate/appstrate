// SPDX-License-Identifier: Apache-2.0

/**
 * An act from « Tous les espaces » runs in the space it names. Entering a space reads the agent
 * FROM that space before acting (its `X-Space-Id`), never from the hidden working one, and hands
 * the act that space; the deletions carry the chosen or the row's space; the spanning reads ask the
 * organization's doors. No write leans on a space held anywhere but its own request.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { reporter } from "../../test/agent-detail.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";
import { libraryItem } from "../../test/library-item.ts";

// `window.location` is where the request scope reads the address: « Tous les espaces ».
const PAGE = "/o/acme/s/all/dashboard";
installSpaStorage({ location: { pathname: PAGE } });

const { $api, client } = await import("../../api/client.ts");
const { packageRest, runRest, studioPath } = await import("../../lib/addresses.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { learnOrgSlugs } = await import("../../lib/request-scope.ts");
const { useAgentSpaceAction } = await import("../use-agent-run-space.ts");
const { packageDetailQueryOptions, useDeletePackage, useForkPackage, usePackageVersions } =
  await import("../use-packages.ts");
const { useDeleteAgentRuns } = await import("../use-mutations.ts");
const { useDeleteAgentMemories, useDeletePersistenceRow, fetchAgentPersistence } =
  await import("../use-persistence.ts");
const { useCanReachInSpace } = await import("../use-can-reach.ts");
const { useIntegrationDetail } = await import("../use-integrations.ts");
const { useImportPackage, useImportFromGithub } = await import("../use-mutations.ts");
const { fetchSchedules } = await import("../use-schedules.ts");
const { useRowSpaceGrants } = await import("../use-permissions.ts");
const { useSetAgentProxy } = await import("../use-proxies.ts");
const { useSetAgentRunSize } = await import("../use-run-size.ts");
const { useSetAgentModel } = await import("../use-models.ts");
const { useUpsertMemberIntegrationPin } = await import("../use-member-integration-pins.ts");
const { useCancelConnectionRequest, useCreateConnectionRequest, useDeclineConnectionRequest } =
  await import("../use-connection-requests.ts");
const { useUpdateIntegrationSettings } = await import("../use-integrations.ts");

const PACKAGE_ID = "@acme/reporter";

/** Atelier is the working space, hidden across spaces; Studio and Coffre run the agent. */
const SPACES = [
  testSpace("spc_a", ["agents:read"]),
  testSpace("spc_b", [
    "agents:read",
    "agents:run",
    "persistence:delete",
    "integrations:read",
    "runs:read",
  ]),
  testSpace("spc_c", ["agents:read", "agents:run"]),
];

const WIRE_DETAIL = reporter({ active: true });

let stubs: { mockRestore: () => void }[] = [];
afterEach(() => {
  for (const stub of stubs) stub.mockRestore();
  stubs = [];
});

/** Renders `node` in Atelier, « Tous les espaces » on, with the space listing seeded and `picked` the page's space. */
function renderInMode(node: React.ReactElement, picked = "spc_b"): QueryClient {
  learnOrgSlugs([{ id: "org_1", slug: "acme" }]);
  const qc = memberSpaceClient(SPACES);
  renderInSpace(node, {
    spanning: true,
    queryClient: qc,
    pageSpace: { pathname: PAGE, spaceId: picked },
  });
  return qc;
}

/** Captures what a hook returns on render, to act on it afterwards. */
function capture<T>(useHook: () => T): { current: T | undefined; Probe: () => null } {
  const box: { current: T | undefined; Probe: () => null } = {
    current: undefined,
    Probe: () => {
      box.current = useHook();
      return null;
    },
  };
  return box;
}

/** The space a typed-client request names: its `params.header` (the one channel a call site uses). */
const spaceOf = (init: unknown) =>
  (init as { params?: { header?: Record<string, string | undefined> } } | undefined)?.params
    ?.header?.["X-Space-Id"];

const until = async (done: () => boolean) => {
  for (let i = 0; i < 50 && !done(); i++) await Bun.sleep(1);
};

describe("entering a space to act there", () => {
  let get: ReturnType<typeof spyOn>;
  beforeEach(() => {
    get = spyOn(client, "GET").mockResolvedValue({
      data: WIRE_DETAIL,
      response: new Response(null, { headers: { ETag: '"v1"' } }),
    });
  });
  afterEach(() => get.mockRestore());

  it("reads the agent from the PAGE'S space before entering it, and acts with that read", async () => {
    const action = capture(() => useAgentSpaceAction(PACKAGE_ID, "agents:run", ["spc_b", "spc_c"]));
    const qc = renderInMode(<action.Probe />, "spc_c");
    let entered: unknown = "not run";
    let actedIn: string | null = null;
    expect(action.current!.ready).toBe(true);

    action.current!.run((spaceId) => {
      actedIn = spaceId;
      entered = qc.getQueryData(
        packageDetailQueryOptions("agent", { orgId: "org_1", spaceId: "spc_c" }, PACKAGE_ID)
          .queryKey,
      );
    });
    await until(() => entered !== "not run");

    expect(get.mock.calls).toHaveLength(1);
    const [path, init] = get.mock.calls[0] as [string, unknown];
    expect(path).toBe("/api/packages/agents/{scope}/{name}");
    expect(spaceOf(init)).toBe("spc_c");
    expect(actedIn as string | null).toBe("spc_c");
    expect((entered as { id?: string } | undefined)?.id).toBe(PACKAGE_ID);
  });

  it("does not enter a space whose read fails", async () => {
    get.mockRejectedValue(new Error("404"));
    const action = capture(() => useAgentSpaceAction(PACKAGE_ID, "agents:run", ["spc_b", "spc_c"]));
    renderInMode(<action.Probe />);
    let ran = false;
    action.current!.run(() => (ran = true));
    await Bun.sleep(5);
    expect(ran).toBe(false);
  });

  it("offers nothing across spaces for an agent active in none of the reader's spaces", () => {
    const action = capture(() => useAgentSpaceAction(PACKAGE_ID, "agents:run", []));
    renderInMode(<action.Probe />);
    expect(action.current!.offered).toBe(false);
  });
});

describe("the deletions name their space", () => {
  let del: ReturnType<typeof spyOn>;
  beforeEach(() => {
    del = spyOn(client, "DELETE").mockResolvedValue({ data: { deleted_count: 0 } });
  });
  afterEach(() => del.mockRestore());

  it("« Supprimer les runs » in the chosen space", async () => {
    const hook = capture(() => useDeleteAgentRuns(PACKAGE_ID));
    renderInMode(<hook.Probe />);
    await hook.current!.mutateAsync("spc_c");
    expect(del.mock.calls[0]![0]).toBe("/api/agents/{scope}/{name}/runs");
    expect(spaceOf(del.mock.calls[0]![1])).toBe("spc_c");
  });

  it("« Supprimer les mémoires » in the chosen space", async () => {
    const hook = capture(() => useDeleteAgentMemories(PACKAGE_ID));
    renderInMode(<hook.Probe />);
    await hook.current!.mutateAsync("spc_b");
    expect(del.mock.calls[0]![0]).toBe("/api/agents/{scope}/{name}/persistence");
    expect(spaceOf(del.mock.calls[0]![1])).toBe("spc_b");
  });

  it("one memory row in its own space, of either kind", async () => {
    const hook = capture(() => useDeletePersistenceRow(PACKAGE_ID));
    renderInMode(<hook.Probe />);
    await hook.current!.mutateAsync({ kind: "pinned", id: 3, spaceId: "spc_b" });
    await hook.current!.mutateAsync({ kind: "archive", id: 4, spaceId: "spc_c" });
    expect((del.mock.calls as unknown[][]).map((call) => [call[0], spaceOf(call[1])])).toEqual([
      ["/api/agents/{scope}/{name}/persistence/pinned/{id}", "spc_b"],
      ["/api/agents/{scope}/{name}/persistence/memories/{id}", "spc_c"],
    ]);
  });
});

describe("deleting a package", () => {
  it("names the package's home, whatever space the page reads in", async () => {
    const del = spyOn(client, "DELETE").mockResolvedValue({});
    stubs.push(del);
    const hook = capture(() => useDeletePackage("skill"));
    // At home in Coffre, shared to Studio: the page reads in Studio, the deletion acts from home.
    const row = libraryItem({
      home_space_id: "spc_c",
      placements: [
        { space_id: "spc_b", via: "shared", state: "active", shared_by: null },
        { space_id: "spc_c", via: "home", state: "active", shared_by: null },
      ],
    });
    learnOrgSlugs([{ id: "org_1", slug: "acme" }]);
    const qc = memberSpaceClient(SPACES);
    qc.setQueryData(
      $api.queryOptions("get", "/api/library", { params: { header: { "X-Org-Id": "org_1" } } })
        .queryKey,
      { object: "library", spaces: [], packages: { agent: [], skill: [row], integration: [] } },
    );
    renderInSpace(<hook.Probe />, {
      spanning: true,
      queryClient: qc,
      pageSpace: { pathname: PAGE, spaceId: "spc_b" },
    });
    await hook.current!.mutateAsync(row.id);
    expect(spaceOf(del.mock.calls[0]![1])).toBe("spc_c");
  });
});

describe("a memory row's delete", () => {
  it("is offered where the row's own space grants it, not the hidden working space", () => {
    const grants = capture(() => useRowSpaceGrants());
    renderInMode(<grants.Probe />);
    expect(grants.current!("spc_b", "persistence:delete")).toBe(true);
    expect(grants.current!("spc_c", "persistence:delete")).toBe(false);
  });
});

describe("the spanning reads of an agent", () => {
  /** A space route's request naming no space: the address's, filled by the middleware. */
  const NO_SPACE = { "X-Org-Id": undefined, "X-Space-Id": undefined };

  let get: ReturnType<typeof spyOn>;
  beforeEach(() => {
    get = spyOn(client, "GET").mockResolvedValue({ data: { object: "list", data: [] } });
  });
  afterEach(() => get.mockRestore());

  it("ask the organization's persistence door, naming no space", async () => {
    await fetchAgentPersistence(PACKAGE_ID, "org_1", { kind: "memory" });
    await fetchAgentPersistence(PACKAGE_ID, null, { kind: "pinned" });
    expect(get.mock.calls).toEqual([
      [
        "/api/orgs/{orgId}/agents/{scope}/{name}/persistence",
        {
          params: {
            path: { orgId: "org_1", scope: "@acme", name: "reporter" },
            query: { kind: "memory" },
          },
        },
      ],
      [
        "/api/agents/{scope}/{name}/persistence",
        {
          params: {
            path: { scope: "@acme", name: "reporter" },
            query: { kind: "pinned" },
            header: NO_SPACE,
          },
        },
      ],
    ]);
  });

  it("ask the schedules narrowed to the agent, the organization's or the space's", async () => {
    await fetchSchedules("org_1", PACKAGE_ID);
    await fetchSchedules(null, PACKAGE_ID);
    expect(get.mock.calls).toEqual([
      [
        "/api/orgs/{orgId}/schedules",
        { params: { path: { orgId: "org_1" }, query: { packageId: PACKAGE_ID } } },
      ],
      ["/api/schedules", { params: { query: { packageId: PACKAGE_ID }, header: NO_SPACE } }],
    ]);
  });
});

describe("resources opened from a spanning list", () => {
  it("judges a row's page in the row's own space", () => {
    const link = capture(() => useCanReachInSpace());
    renderInMode(<link.Probe />);
    // A package page addressed in one space is retargeted to the row's space and judged there.
    const target = studioPath(
      { org: "acme", space: "spc_a" },
      packageRest("integration", PACKAGE_ID),
    );
    expect(link.current!(target, "spc_c")).toBe(false);
    expect(link.current!(target, "spc_b")).toBe(true);
  });

  it("keeps a run's link under « Tous les espaces », judged across them whatever the row's space", () => {
    const link = capture(() => useCanReachInSpace());
    renderInMode(<link.Probe />);
    const target = studioPath({ org: "acme", space: "all" }, runRest(PACKAGE_ID, "run_1"));
    expect(link.current!(target, "spc_a")).toBe(true);
    expect(link.current!(target, "spc_b")).toBe(true);
  });

  it("reads the dependency's tools and versions where it is listed, without switching the editor", () => {
    const probe = capture(() => ({
      tools: useIntegrationDetail(PACKAGE_ID, "spc_b"),
      versions: usePackageVersions("integration", PACKAGE_ID, "spc_b"),
    }));
    const qc = renderInMode(<probe.Probe />);
    for (const path of [
      "/api/integrations/{packageId}",
      "/api/packages/integrations/{scope}/{name}/versions",
    ]) {
      const query = qc.getQueryCache().find({ queryKey: ["get", path], exact: false });
      expect(query?.queryKey[2]).toMatchObject({ params: { header: { "X-Space-Id": "spc_b" } } });
      expect(query?.options).toMatchObject({ enabled: true });
    }
  });

  it("refreshes a previously opened catalogue after making and deleting a copy", async () => {
    const copy = "@acme/copy";
    stubs.push(
      spyOn(client, "POST").mockResolvedValue({ data: { id: copy, forked_from: PACKAGE_ID } }),
      spyOn(client, "DELETE").mockResolvedValue({}),
    );
    const hook = capture(() => ({ fork: useForkPackage(), remove: useDeletePackage("agent") }));
    const qc = renderInMode(<hook.Probe />);
    const catalogue = ["get", "/api/library", { params: { header: { "X-Org-Id": "org_1" } } }];
    qc.setQueryData(catalogue, [PACKAGE_ID]);
    await hook.current!.fork.mutateAsync({ packageId: PACKAGE_ID, spaceId: "spc_b" });
    expect(qc.getQueryState(catalogue)?.isInvalidated).toBe(true);

    qc.setQueryData(catalogue, [PACKAGE_ID, copy]);
    await hook.current!.remove.mutateAsync(copy);
    expect(qc.getQueryState(catalogue)?.isInvalidated).toBe(true);
  });

  it("imports archives and GitHub dependencies in the selected space while the editor stays put", async () => {
    const post = spyOn(client, "POST").mockResolvedValue({
      data: {
        packageId: PACKAGE_ID,
        root_package_id: PACKAGE_ID,
        type: "integration",
        version: "1.0.0",
      },
    });
    stubs.push(post);
    const imports = capture(() => ({ archive: useImportPackage(), github: useImportFromGithub() }));
    renderInMode(<imports.Probe />);
    for (const name of ["a.afps", "a.afps-bundle"]) {
      await imports.current!.archive.mutateAsync({
        file: new File(["example"], name),
        spaceId: "spc_b",
        type: "integration",
      });
    }
    await imports.current!.github.mutateAsync({
      url: "https://github.com/acme/a",
      type: "integration",
      spaceId: "spc_b",
    });
    const calls: readonly (readonly unknown[])[] = post.mock.calls;
    expect(calls.map(([path]) => path)).toEqual([
      "/api/packages/import",
      "/api/packages/import-bundle",
      "/api/packages/import-github",
    ]);
    for (const [, init] of calls) expect(spaceOf(init)).toBe("spc_b");
  });
});

describe("the writes of a page reading one space name it", () => {
  const sent: { method: string; path: string; space: string | undefined }[] = [];
  beforeEach(() => {
    sent.length = 0;
    for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
      stubs.push(
        spyOn(client, method).mockImplementation((async (path: string, init?: unknown) => {
          sent.push({ method, path, space: spaceOf(init) });
          return { data: { schedules_disabled_count: 0 } };
        }) as never),
      );
    }
  });

  it("sends the page's space with every write, the address naming none", async () => {
    const hooks = capture(() => ({
      proxy: useSetAgentProxy(PACKAGE_ID),
      runSize: useSetAgentRunSize(PACKAGE_ID),
      model: useSetAgentModel(PACKAGE_ID),
      pin: useUpsertMemberIntegrationPin(),
      settings: useUpdateIntegrationSettings(),
      request: useCreateConnectionRequest(),
      cancel: useCancelConnectionRequest(),
      decline: useDeclineConnectionRequest(),
    }));
    // « Tous les espaces », on the page of a resource read in Atelier.
    renderInMode(<hooks.Probe />);
    const h = hooks.current!;
    await h.proxy.mutateAsync(null);
    await h.runSize.mutateAsync(null);
    await h.model.mutateAsync(null);
    await h.pin.mutateAsync({
      agentPackageId: PACKAGE_ID,
      integrationId: "@acme/i",
      connectionIds: [],
    });
    await h.settings.mutateAsync({
      params: { path: { packageId: "@acme/i" } },
      body: { block_user_connections: true },
    });
    await h.request.mutateAsync({
      body: {
        integration_package_id: "@acme/i",
        auth_key: "oauth",
        scope_set_id: "ss_1",
        recipient_user_ids: [],
      },
    });
    await h.cancel.mutateAsync({ params: { path: { id: "cr_1" } } });
    await h.decline.mutateAsync({ params: { path: { id: "cr_1" } } });
    expect(sent.map((call) => call.space)).toEqual(Array(8).fill("spc_a"));
  });
});
