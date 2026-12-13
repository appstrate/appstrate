// SPDX-License-Identifier: Apache-2.0

/**
 * The agent page in « Tous les espaces »: its header names the spaces the agent runs in and no
 * working space, so nothing on it may act in, or be judged by, the hidden working space. A deed
 * that needs a space acts in the page's space (one picker, its default the agent's home), greyed
 * where that space cannot take it, and the run is judged in the space it enters. Where the agent
 * goes (access, activation, owner) is the catalogue's, never the page's. With a space selected,
 * every deed acts there as before.
 */

import { afterAll, describe, expect, it } from "bun:test";
import type { QueryClient } from "@tanstack/react-query";
import { ALL_SPACES, studioPath, type StudioRest } from "../../lib/addresses.ts";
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
const { TEST_ORG, memberSpaceClient, renderInSpace, testSpace } =
  await import("../../test/space-context.ts");
const { packageDetailQueryOptions } = await import("../../hooks/use-packages.ts");
const { ACROSS_SPACES, paginatedRunsKeys, persistenceKeys } =
  await import("../../lib/query-keys.ts");
const { useAgentActions } = await import("../package-detail/use-agent-actions.tsx");
const { AgentRunButton } = await import("../package-detail/agent-run-button.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const PACKAGE_ID = "@acme/reporter";
const DEEDS = ["agents:read", "agents:write", "agents:run", "runs:delete", "runs:read-all"];

/** The working space (Atelier, hidden across spaces) and two others. */
const SPACES = [
  testSpace("spc_a", ["agents:read", "agents:run", "spaces:read"]),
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
  spanning: boolean,
  node: React.ReactElement,
  seed: (qc: QueryClient) => void = () => {},
  {
    picked,
    rest,
    readSpace,
  }: {
    picked?: string;
    rest?: StudioRest;
    /** The space the page reads in (`ReadSpaceProvider`); `spc_a` by default. */
    readSpace?: string;
  } = {},
) {
  // Without an address of its own the page is the dashboard: Studio is the page's space unless
  // another is picked.
  const pathname = studioPath({ org: TEST_ORG.slug, space: spanning ? ALL_SPACES : "spc_a" }, rest);
  const pageSpace = picked || !rest ? { pathname, spaceId: picked ?? "spc_b" } : undefined;
  const qc = memberSpaceClient(SPACES);
  qc.setQueryData(
    $api.queryOptions("get", "/api/library", { params: { header: { "X-Org-Id": "org_1" } } })
      .queryKey,
    LIBRARY,
  );
  seed(qc);
  return renderInSpace(node, {
    spanning,
    queryClient: qc,
    rest,
    pageSpace,
    spaceId: readSpace,
  });
}

type AgentDeed =
  "runWithOptions" | "addSchedule" | "activate" | "deactivate" | "clearRuns" | "clearMemories";

/** One deed of the agent menu: `offered|label|spaces of its sub-menu|disabled`. */
function DeedProbe({ of }: { of: AgentDeed }) {
  const { deeds } = useAgentActions(PACKAGE_ID);
  const deed = deeds?.[of];
  if (!deed) return <p>none</p>;
  return (
    <p>{`${deed.offered}|${deed.label ?? ""}|${deed.inSpaces?.spaces.map((s) => s.id).join(",") ?? ""}|${deed.disabled ? "disabled" : ""}`}</p>
  );
}

const detailKey = (spaceId: string) =>
  packageDetailQueryOptions("agent", { orgId: "org_1", spaceId }, PACKAGE_ID).queryKey;

/** The agent's runs across spaces: its latest one and those in flight, as « Tous les espaces » reads them. */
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
  spanning: boolean,
  of: AgentDeed,
  seed: (qc: QueryClient) => void = () => {},
  picked?: string,
) =>
  renderIn(
    spanning,
    <DeedProbe of={of} />,
    (qc) => {
      qc.setQueryData(detailKey("spc_a"), reporter());
      seed(qc);
    },
    { picked },
  );

/** The agent menu's first group: `group:entry ids`. */
function FirstGroupProbe() {
  const { sections } = useAgentActions(PACKAGE_ID);
  const first = sections?.[0];
  return <p>{first ? `${first.group}:${first.entries.map((e) => e.id).join(",")}` : "none"}</p>;
}

describe("« Voir le package » (the agent menu)", () => {
  it("heads the menu, as on the skill's and the integration's pages", () => {
    const html = renderIn(false, <FirstGroupProbe />, (qc) =>
      qc.setQueryData(detailKey("spc_a"), reporter()),
    );
    expect(html).toContain("<p>build:view-package</p>");
  });
});

describe("the agent's deeds across spaces", () => {
  it("act in the page's space, greyed where it does not grant them", () => {
    expect(probe(true, "runWithOptions")).toContain("<p>true|||</p>");
    // Studio alone grants writing schedules.
    expect(probe(true, "addSchedule")).toContain("<p>true|||</p>");
    expect(probe(true, "addSchedule", undefined, "spc_c")).toContain("<p>true|||disabled</p>");
  });

  it("CONTROL: act in the working space under their own label in one space", () => {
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
});

describe("« Activer » / « Désactiver » (spec §6.2)", () => {
  /** The deed in the space the page reads the agent in, both libraries answering for it. */
  const switchProbe = (spanning: boolean, of: "activate" | "deactivate", readSpace: string) =>
    renderIn(
      spanning,
      <DeedProbe of={of} />,
      (qc) => {
        qc.setQueryData(detailKey(readSpace), reporter());
        qc.setQueryData(
          $api.queryOptions("get", "/api/spaces/{id}/library", {
            params: { path: { id: readSpace }, header: { "X-Org-Id": "org_1" } },
          }).queryKey,
          LIBRARY,
        );
      },
      { readSpace },
    );

  it("switches on the read space's placement where it is off, never where it runs", () => {
    // Atelier holds it switched off; Studio runs it.
    expect(switchProbe(true, "activate", "spc_a")).toContain("<p>true|||</p>");
    expect(switchProbe(true, "activate", "spc_b")).toContain("<p>false|||</p>");
    expect(switchProbe(false, "activate", "spc_a")).toContain("<p>true|||</p>");
  });

  it("switches off the read space's placement where it runs and the verdict there allows it", () => {
    expect(switchProbe(true, "deactivate", "spc_b")).toContain("<p>true|||</p>");
    expect(switchProbe(false, "deactivate", "spc_b")).toContain("<p>true|||</p>");
    // Off in Atelier: nothing to switch off.
    expect(switchProbe(true, "deactivate", "spc_a")).toContain("<p>false|||</p>");
  });

  it("offers no « Désactiver » where the served verdict refuses it", () => {
    const refused = {
      ...LIBRARY,
      packages: {
        ...LIBRARY.packages,
        agent: [
          {
            ...LIBRARY.packages.agent[0]!,
            activation: [{ spaceId: "spc_b", activate: "allowed", deactivate: "forbidden" }],
          },
        ],
      },
    };
    const html = renderIn(
      true,
      <DeedProbe of="deactivate" />,
      (qc) => {
        qc.setQueryData(detailKey("spc_b"), reporter());
        qc.setQueryData(
          $api.queryOptions("get", "/api/library", { params: { header: { "X-Org-Id": "org_1" } } })
            .queryKey,
          refused,
        );
      },
      { readSpace: "spc_b" },
    );
    expect(html).toContain("<p>false|||</p>");
  });
});

describe("« Lancer » across spaces", () => {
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
      // The page reads the agent in its home, Studio (`usePackageReadSpace`).
      (qc) =>
        qc.setQueryData(
          detailKey("spc_b"),
          reporter({ space_ids: spaceIds, read_space_ids: spaceIds }),
        ),
      { rest: "agents/@acme/reporter", picked, readSpace: "spc_b" },
    );

  it("reads plain « Lancer », its space picked in the split button's right half", () => {
    const html = split(["spc_b", "spc_c"]);
    expect(label(html)).toBe(i18n.t("detail.run", { ns: "agents" }));
    expect(html).toContain('data-slot="button-group"');
    // The agent's home (Studio) is the default; the picker names it and opens the choice.
    expect(html).toContain('aria-label="Espace : Studio"');
    expect(html).toContain('data-testid="page-space-picker"');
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

  it("CONTROL: is held back in one space, the working space being named", () => {
    const html = renderIn(
      false,
      <AgentRunButton packageId={PACKAGE_ID} versionLabel={undefined} />,
      seedDetail,
    );
    expect(button(html)).toContain('disabled=""');
  });
});
