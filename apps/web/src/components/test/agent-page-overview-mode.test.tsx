// SPDX-License-Identifier: Apache-2.0

/**
 * The agent page in « Tous les espaces »: its header names the spaces the agent runs in and no
 * working space, so nothing on it may act in, or be judged by, the hidden working space. A deed
 * that needs a space asks it — one click naming it when one space fits, the menu of them when
 * several do, nothing when none does — and the run is judged in the space chosen at launch.
 * Placing the agent is « Gérer l'accès… » alone, which decides every space at once. With a
 * space selected, every deed acts there as before.
 */

import { afterAll, describe, expect, it } from "bun:test";
import type { QueryClient } from "@tanstack/react-query";
import type { AgentDetail } from "@appstrate/shared-types";
import { reporter } from "../../test/agent-detail.ts";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { origin: "https://app.example.test" },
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

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { $api } = await import("../../api/client.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { packageDetailQueryOptions } = await import("../../hooks/use-packages.ts");
const { ACROSS_SPACES, paginatedRunsKeys, persistenceKeys } =
  await import("../../lib/query-keys.ts");
const { usePackageActions } = await import("../package-detail/use-package-actions.tsx");
const { useAgentActions } = await import("../package-detail/use-agent-actions.tsx");
const { AgentRunButton } = await import("../package-detail/agent-run-button.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const PACKAGE_ID = "@acme/reporter";
const DEEDS = ["agents:read", "agents:write", "agents:run", "runs:delete", "runs:read-all"];

/** The working space (Atelier, hidden in the mode) and two others. */
const SPACES = [
  testSpace("spc_a", ["agents:read", "agents:run"]),
  testSpace("spc_b", [...DEEDS, "schedules:write", "persistence:read", "persistence:delete"]),
  testSpace("spc_c", [...DEEDS, "persistence:read", "persistence:delete"]),
];

/** The organization library's row: off in Atelier, on (shared) in Studio, not placed in Coffre. */
const LIBRARY = {
  object: "library",
  spaces: SPACES.map(({ id, name }) => ({ id, name })),
  packages: {
    agent: [
      {
        id: PACKAGE_ID,
        access: { all_team_spaces: false, space_ids: ["spc_b"] },
        allowed_actions: [],
        placements: [
          {
            space_id: "spc_a",
            via: "home",
            state: "inactive",
            shared_by: null,
          },
          {
            space_id: "spc_b",
            via: "shared",
            state: "active",
            shared_by: null,
          },
        ],
        activation: [
          { spaceId: "spc_a", activate: "allowed", deactivate: "allowed" },
          { spaceId: "spc_b", activate: "allowed", deactivate: "allowed" },
          { spaceId: "spc_c", activate: "allowed", deactivate: "forbidden" },
        ],
      },
    ],
    skill: [],
    integration: [],
  },
};

/** Renders `node` with `picked` as the page's space (Studio unless said otherwise). */
function renderIn(
  overview: boolean,
  node: React.ReactElement,
  seed: (qc: QueryClient) => void = () => {},
  { picked, initialEntries }: { picked?: string; initialEntries?: string[] } = {},
) {
  // Without an address the page is "/": Studio is the page's space unless another is picked.
  const pageSpace =
    picked || !initialEntries
      ? { pathname: initialEntries?.[0] ?? "/", spaceId: picked ?? "spc_b" }
      : undefined;
  const qc = memberSpaceClient(SPACES);
  qc.setQueryData(
    $api.queryOptions("get", "/api/library", { params: { header: { "X-Org-Id": "org_1" } } })
      .queryKey,
    LIBRARY,
  );
  seed(qc);
  return renderInSpace(node, { overview, queryClient: qc, initialEntries, pageSpace });
}

const NONE = { offered: false };

/** The menu's visible entries: `id|label|spaces of its sub-menu`, `data-disabled` when greyed. */
function MenuProbe({
  isActiveHere,
  source = "local",
  deletable = false,
  writable = false,
  historical = false,
  integration = false,
  home = "spc_b",
}: {
  isActiveHere?: boolean;
  source?: AgentDetail["source"];
  deletable?: boolean;
  writable?: boolean;
  historical?: boolean;
  /** Read as an integration, whose move also asks `integrations:configure` in its home. */
  integration?: boolean;
  /** The home as the reader sees it; `null` when they cannot see it. */
  home?: string | null;
}) {
  const { sections } = usePackageActions({
    packageId: PACKAGE_ID,
    type: integration ? "integration" : "agent",
    detail: reporter({
      source,
      home_deletable: deletable,
      home_writable: writable,
      home_space_id: home,
    }),
    isHistoricalVersion: historical,
    isActiveHere,
    agent: integration
      ? undefined
      : {
          runWithOptions: NONE,
          addSchedule: NONE,
          bundle: NONE,
          clearRuns: NONE,
          clearMemories: NONE,
        },
  });
  return (
    <ul>
      {sections
        .flatMap((section) => section.entries)
        .map((entry) => (
          <li key={entry.id} data-disabled={entry.disabled ? "" : undefined}>
            {`${entry.id}|${entry.label}|${entry.inSpaces?.spaces.map((s) => s.id).join(",") ?? ""}`}
          </li>
        ))}
    </ul>
  );
}

const entry = (html: string, id: string) =>
  html.match(new RegExp(`<li[^>]*>${id}\\|([^<]*)</li>`))?.[1] ?? null;
const disabledEntry = (html: string, id: string) =>
  new RegExp(`<li data-disabled="">${id}\\|`).test(html);

const AUDIENCE = "access|Gérer l'accès…|";
const MOVE_HOME = "move-home|Changer de propriétaire…|";

describe("the Actions menu in the mode", () => {
  it("switches the agent on in a space it names, off in the page's, beside « Gérer l'accès… »", () => {
    const html = renderIn(true, <MenuProbe isActiveHere={false} />);
    // Off in Atelier, running in Studio, not placed in Coffre: on asks among the two spaces
    // whose verdict allows it, off acts in the page's space where it runs.
    expect(entry(html, "activate")).toBe("Activer dans…|spc_a,spc_c");
    expect(entry(html, "deactivate")).toBe("Désactiver|");
    expect(disabledEntry(html, "deactivate")).toBe(false);
    // Another page space, where it does not run: shown, greyed.
    const elsewhere = renderIn(true, <MenuProbe isActiveHere={false} />, undefined, {
      picked: "spc_c",
    });
    expect(disabledEntry(elsewhere, "deactivate")).toBe(true);
    expect(entry(html, "remove-here")).toBeNull();
    // The reader does not share it (`home_shareable: false`), yet holds placement deeds.
    expect(html).toContain(`<li>${AUDIENCE}</li>`);
  });

  it("copies into the page's space, among those the reader writes agents in", () => {
    // A system agent is duplicated, never edited in place.
    const html = renderIn(true, <MenuProbe source="system" />);
    expect(entry(html, "fork")).toBe("Dupliquer|");
    expect(disabledEntry(html, "fork")).toBe(false);
    // Atelier does not grant `agents:write`: the copy cannot go there.
    expect(
      disabledEntry(
        renderIn(true, <MenuProbe source="system" />, undefined, { picked: "spc_a" }),
        "fork",
      ),
    ).toBe(true);
  });

  const noDeeds = (qc: QueryClient) =>
    qc.setQueryData(
      $api.queryOptions("get", "/api/library", { params: { header: { "X-Org-Id": "org_1" } } })
        .queryKey,
      { ...LIBRARY, packages: { ...LIBRARY.packages, agent: [] } },
    );

  it("offers none of them where no space allows it", () => {
    const html = renderIn(true, <MenuProbe />, noDeeds);
    expect(entry(html, "activate")).toBeNull();
    expect(entry(html, "deactivate")).toBeNull();
    expect(entry(html, "remove-here")).toBeNull();
    expect(entry(html, "access")).toBeNull();
  });

  it("offers « Changer de propriétaire… » to a writer, without « Gérer l'accès… »", () => {
    // `home_shareable: false` and no placement deed: moving the home is the writer's one deed.
    const html = renderIn(true, <MenuProbe writable />, noDeeds);
    expect(html).toContain(`<li>${MOVE_HOME}</li>`);
    expect(entry(html, "access")).toBeNull();
    // CONTROL: the same reader without the write verdict.
    expect(entry(renderIn(true, <MenuProbe />, noDeeds), "move-home")).toBeNull();
  });

  it("offers no move for a system package, and the move whatever version is viewed", () => {
    expect(entry(renderIn(true, <MenuProbe writable source="system" />), "move-home")).toBeNull();
    // The home is the package's, not the version's: a writer reading an old one still moves it.
    expect(renderIn(true, <MenuProbe writable historical />)).toContain(`<li>${MOVE_HOME}</li>`);
  });

  it("offers an integration's move only where its home also grants `integrations:configure`", () => {
    const configuring = (qc: QueryClient) =>
      qc.setQueryData(
        $api.queryOptions("get", "/api/spaces", { params: { header: { "X-Org-Id": "org_1" } } })
          .queryKey,
        {
          object: "list",
          hasMore: false,
          data: [SPACES[0], testSpace("spc_b", ["integrations:configure"]), SPACES[2]],
        },
      );
    // Studio, its home, grants the type's write (the server's verdict) but not the clients' governance.
    expect(entry(renderIn(true, <MenuProbe writable integration />), "move-home")).toBeNull();
    expect(renderIn(true, <MenuProbe writable integration />, configuring)).toContain(
      `<li>${MOVE_HOME}</li>`,
    );
    // A home the reader cannot see grants nothing they can tell.
    expect(
      entry(
        renderIn(true, <MenuProbe writable integration home={null} />, configuring),
        "move-home",
      ),
    ).toBeNull();
  });

  it("CONTROL: acts in the working space out of the mode", () => {
    // « Activer » is the page's activation flow: the organization library's verdict for the
    // working space, where the agent is off, under its plain label. The space library, seeded
    // empty, offers no other switch.
    const html = renderIn(false, <MenuProbe isActiveHere={false} />, (qc) =>
      qc.setQueryData(
        [
          "get",
          "/api/spaces/{id}/library",
          { params: { path: { id: "spc_a" }, header: { "X-Org-Id": "org_1" } } },
        ],
        { ...LIBRARY, packages: { agent: [], skill: [], integration: [] } },
      ),
    );
    expect(entry(html, "activate")).toBe("Activer|");
    expect(entry(html, "deactivate")).toBeNull();
    // « Gérer l'accès… » reads the organization library row in both modes: it holds placement deeds.
    expect(html).toContain(`<li>${AUDIENCE}</li>`);
    // Atelier does not grant `agents:write`: no fork.
    expect(entry(renderIn(false, <MenuProbe source="system" />), "fork")).toBeNull();
    // Moving the home is not bound to the working space: the writer has it here too.
    expect(renderIn(false, <MenuProbe writable />)).toContain(`<li>${MOVE_HOME}</li>`);
  });
});

describe("the placement deeds with a space selected", () => {
  /** The working space's library: the agent shared to Atelier, `state` there. */
  const seedSpaceLibrary = (state: "active" | "inactive") => (qc: QueryClient) =>
    qc.setQueryData(
      [
        "get",
        "/api/spaces/{id}/library",
        { params: { path: { id: "spc_a" }, header: { "X-Org-Id": "org_1" } } },
      ],
      {
        ...LIBRARY,
        packages: {
          ...LIBRARY.packages,
          agent: [
            {
              id: PACKAGE_ID,
              access: { all_team_spaces: false, space_ids: ["spc_a"] },
              allowed_actions: [],
              placements: [{ space_id: "spc_a", via: "shared", state, shared_by: null }],
              activation: [{ spaceId: "spc_a", activate: "allowed", deactivate: "allowed" }],
            },
          ],
        },
      },
    );

  it("read their plain label in the menu, naming no space, beside « Gérer l'accès… »", () => {
    const off = renderIn(false, <MenuProbe isActiveHere={false} />, seedSpaceLibrary("inactive"));
    expect(entry(off, "activate")).toBe("Activer|");
    const on = renderIn(false, <MenuProbe isActiveHere />, seedSpaceLibrary("active"));
    expect(entry(on, "deactivate")).toBe("Désactiver|");
    expect(entry(on, "remove-here")).toBe("Retirer|");
    // A placement holder opens the dialog too, sharer or not.
    expect(on).toContain(`<li>${AUDIENCE}</li>`);
  });
});

type AgentDeed = "runWithOptions" | "addSchedule" | "bundle" | "clearRuns" | "clearMemories";

/** One deed of the agent menu: `offered|label|spaces of its sub-menu|disabled`. */
function DeedProbe({ of }: { of: AgentDeed }) {
  const { dropdown } = useAgentActions({
    packageId: PACKAGE_ID,
    isHistoricalVersion: false,
    downloadVersion: "1.0.0",
    downloadPackage: () => {},
    downloadBundle: () => {},
    onCreateVersion: () => {},
  });
  const deed = dropdown?.agent?.[of];
  if (!deed) return <p>none</p>;
  return (
    <p>{`${deed.offered}|${deed.label ?? ""}|${deed.inSpaces?.spaces.map((s) => s.id).join(",") ?? ""}|${deed.disabled ? "disabled" : ""}`}</p>
  );
}

const detailKey = (spaceId: string) =>
  packageDetailQueryOptions("agent", { orgId: "org_1", spaceId }, PACKAGE_ID).queryKey;

/** The agent's runs across spaces: its latest one and those in flight, as the overview reads them. */
function seedRuns(
  qc: QueryClient,
  {
    latest,
    inFlight,
    hasMore = false,
  }: { latest: string[]; inFlight: string[]; hasMore?: boolean },
) {
  const page = (spaceIds: string[]) => ({
    pages: [
      {
        object: "list",
        data: spaceIds.map((spaceId, i) => ({ id: `run_${i}`, status: "running", spaceId })),
        total: spaceIds.length,
        hasMore,
      },
    ],
    pageParams: [undefined],
  });
  const key = (status: string | undefined, limit: number) =>
    paginatedRunsKeys.list(
      "org_1",
      ACROSS_SPACES,
      `/agents/${PACKAGE_ID}/runs`,
      undefined,
      undefined,
      status,
      undefined,
      undefined,
      undefined,
      undefined,
      limit,
    );
  qc.setQueryData(key(undefined, 1), page(latest));
  qc.setQueryData(key("pending,running", 25), page(inFlight));
}

const seedMemories = (qc: QueryClient, spaceIds: string[]) =>
  qc.setQueryData(
    persistenceKeys.list("org_1", ACROSS_SPACES, "agent-memories", PACKAGE_ID, { kind: "memory" }),
    spaceIds.map((spaceId, i) => ({
      id: i,
      content: "note",
      runId: null,
      actor_type: "shared",
      actor_id: null,
      createdAt: null,
      spaceId,
    })),
  );

const probe = (
  overview: boolean,
  of: AgentDeed,
  seed: (qc: QueryClient) => void = () => {},
  picked?: string,
) =>
  renderIn(
    overview,
    <DeedProbe of={of} />,
    (qc) => {
      qc.setQueryData(detailKey("spc_a"), reporter());
      seed(qc);
    },
    { picked },
  );

describe("the agent's deeds in the mode", () => {
  it("act in the page's space, greyed where it does not grant them", () => {
    expect(probe(true, "runWithOptions")).toContain("<p>true|||</p>");
    // Studio alone grants writing schedules.
    expect(probe(true, "addSchedule")).toContain("<p>true|||</p>");
    expect(probe(true, "addSchedule", undefined, "spc_c")).toContain("<p>true|||disabled</p>");
  });

  it("CONTROL: act in the working space under their own label out of the mode", () => {
    expect(probe(false, "runWithOptions")).toContain("<p>true|||</p>");
    expect(probe(false, "addSchedule")).toContain("<p>false|||</p>");
  });

  it("offer « Supprimer les runs » where runs may be deleted and none is in flight", () => {
    // Runs in Studio and Coffre may be deleted; Coffre has one in flight.
    const html = probe(true, "clearRuns", (qc) =>
      seedRuns(qc, { latest: ["spc_c"], inFlight: ["spc_c"] }),
    );
    expect(html).toContain("<p>true|||</p>");
  });

  it("can clear a switched-off placement when another space fills the first page of running runs", () => {
    const html = probe(true, "clearRuns", (qc) => {
      qc.setQueryData(detailKey("spc_a"), reporter({ space_ids: ["spc_c"] }));
      seedRuns(qc, { latest: ["spc_b"], inFlight: Array(25).fill("spc_c"), hasMore: true });
    });
    expect(html).toContain("<p>true|||</p>");
  });

  it("hold « Supprimer les runs » back while every such space has a run in flight", () => {
    const html = probe(true, "clearRuns", (qc) =>
      seedRuns(qc, { latest: ["spc_b"], inFlight: ["spc_b", "spc_c"] }),
    );
    expect(html).toContain("|disabled</p>");
  });

  it("offer no « Supprimer les runs » for an agent that never ran, whatever the hidden space says", () => {
    expect(probe(true, "clearRuns", (qc) => seedRuns(qc, { latest: [], inFlight: [] }))).toContain(
      "<p>false|||</p>",
    );
  });

  it("offer « Supprimer les mémoires » in the spaces that hold memory and grant deleting it", () => {
    expect(probe(true, "clearMemories", (qc) => seedMemories(qc, ["spc_b", "spc_b"]))).toContain(
      "<p>true|||</p>",
    );
    // Memory in Studio alone: greyed in Coffre, the page's space.
    expect(
      probe(true, "clearMemories", (qc) => seedMemories(qc, ["spc_b", "spc_b"]), "spc_c"),
    ).toContain("<p>true|||disabled</p>");
    expect(probe(true, "clearMemories", (qc) => seedMemories(qc, []))).toContain("<p>false|||</p>");
  });

  it("offer the bundle from a space the agent runs in, though off in the hidden one, naming none", () => {
    expect(probe(true, "bundle")).toContain("<p>true|||</p>");
  });

  it("CONTROL: offer the bundle out of the mode only where the agent is active", () => {
    expect(probe(false, "bundle")).toContain("<p>false|||</p>");
  });
});

describe("« Supprimer » in the mode", () => {
  const runsInFlight = (inFlight: string[]) => (qc: QueryClient) =>
    seedRuns(qc, { latest: inFlight, inFlight });

  it("waits for the agent's runs in flight in every space", () => {
    const html = renderIn(true, <MenuProbe deletable />, runsInFlight(["spc_c"]));
    expect(disabledEntry(html, "delete")).toBe(true);
  });

  it("is open once no run is in flight anywhere, whatever the hidden space counts", () => {
    const html = renderIn(true, <MenuProbe deletable />, runsInFlight([]));
    expect(entry(html, "delete")).not.toBeNull();
    expect(disabledEntry(html, "delete")).toBe(false);
  });
});

describe("« Lancer » in the mode", () => {
  const seedDetail = (qc: QueryClient) =>
    qc.setQueryData(
      packageDetailQueryOptions("agent", { orgId: "org_1", spaceId: "spc_a" }, PACKAGE_ID).queryKey,
      reporter(),
    );
  const button = (html: string) => html.match(/<button[^>]*>/)?.[0] ?? "";

  it("is not held back by the hidden working space, where the agent is off", () => {
    const html = renderIn(
      true,
      <AgentRunButton packageId={PACKAGE_ID} versionLabel={undefined} />,
      seedDetail,
    );
    expect(button(html)).not.toContain('disabled=""');
    expect(html).not.toContain(i18n.t("detail.titleNotActive", { ns: "agents" }));
  });

  it("is held back, saying so, when the agent is active in none of the reader's spaces", () => {
    const html = renderIn(
      true,
      <AgentRunButton packageId={PACKAGE_ID} versionLabel={undefined} />,
      (qc) => qc.setQueryData(detailKey("spc_a"), reporter({ space_ids: [] })),
    );
    expect(button(html)).toContain('disabled=""');
    expect(html).toContain(i18n.t("detail.titleNotActiveAcross", { ns: "agents" }));
  });

  const label = (html: string) => button(html).match(/title="([^"]*)"/)?.[1] ?? null;
  const split = (spaceIds: string[], picked?: string) =>
    renderIn(
      true,
      <AgentRunButton packageId={PACKAGE_ID} versionLabel={undefined} picker />,
      (qc) =>
        qc.setQueryData(
          detailKey("spc_a"),
          reporter({ space_ids: spaceIds, read_space_ids: spaceIds }),
        ),
      { initialEntries: ["/agents/@acme/reporter"], picked },
    );

  it("reads plain « Lancer », its space picked in the split button's right half", () => {
    const html = split(["spc_b", "spc_c"]);
    expect(label(html)).toBe(i18n.t("detail.run", { ns: "agents" }));
    expect(html).toContain('data-slot="button-group"');
    // The agent's home (Studio) is the default; the picker names it and opens the choice.
    expect(html).toContain('aria-label="Espace : Studio"');
    expect(html).toContain('data-testid="page-space-picker"');
  });

  it("draws the one space it runs in as a tile alone, without a chevron", () => {
    const html = split(["spc_b"]);
    expect(html).toContain('aria-label="Espace : Studio"');
    expect(html).not.toContain('data-testid="page-space-picker"');
  });

  it("follows the picked space, where it runs the agent", () => {
    const html = split(["spc_b", "spc_c"], "spc_c");
    expect(html).toContain('aria-label="Espace : Coffre"');
    expect(button(html)).not.toContain('disabled=""');
  });

  it("CONTROL: reads plain « Lancer » with a space selected", () => {
    const html = renderIn(
      false,
      <AgentRunButton packageId={PACKAGE_ID} versionLabel={undefined} />,
      (qc) => qc.setQueryData(detailKey("spc_a"), reporter({ active: true, space_ids: ["spc_a"] })),
    );
    expect(label(html)).toBe(i18n.t("detail.run", { ns: "agents" }));
  });

  it("CONTROL: is held back out of the mode, the working space being named", () => {
    const html = renderIn(
      false,
      <AgentRunButton packageId={PACKAGE_ID} versionLabel={undefined} />,
      seedDetail,
    );
    expect(button(html)).toContain('disabled=""');
  });
});
