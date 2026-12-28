// SPDX-License-Identifier: Apache-2.0

/**
 * The agent page in « Tous les espaces »: its header names the spaces the agent runs in and no
 * working space, so nothing on it may act in, or be judged by, the hidden working space. A deed
 * that needs a space asks it at click (a step, or a field in its confirmation), and is offered
 * while some space can take it; the run is judged in the space it enters. Where the agent goes
 * (access, activation, owner) is the catalogue's, never the page's: « Activer » and « Désactiver »
 * give way to a link to the sheet's « Accès ». With a space selected, every deed acts there as before.
 */

import { afterAll, describe, expect, it } from "bun:test";
import type { QueryClient } from "@tanstack/react-query";
import type { StudioRest } from "../../lib/addresses.ts";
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
const { useAgentActions } = await import("../package-detail/use-agent-actions.tsx");
const { AgentPageButton } = await import("../package-detail/agent-page-button.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const PACKAGE_ID = "@acme/reporter";
const DEEDS = [
  "agents:read",
  "agents:write",
  "agents:run",
  "runs:delete",
  "runs:read-all",
  "spaces:read",
];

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

/** Renders `node` in « Tous les espaces » or in the working space. */
function renderIn(
  spanning: boolean,
  node: React.ReactElement,
  seed: (qc: QueryClient) => void = () => {},
  {
    rest,
    readSpace,
  }: {
    rest?: StudioRest;
    /** The space the page reads in (`ReadSpaceProvider`); `spc_a` by default. */
    readSpace?: string;
  } = {},
) {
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
    spaceId: readSpace,
  });
}

type AgentDeed =
  "runWithOptions" | "addSchedule" | "activate" | "deactivate" | "clearRuns" | "clearMemories";

/** One deed of the agent menu: `offered|disabled`. */
function DeedProbe({ of }: { of: AgentDeed }) {
  const { deeds } = useAgentActions(PACKAGE_ID);
  const deed = deeds?.[of];
  if (!deed) return <p>none</p>;
  return <p>{`${deed.offered}|${deed.disabled ? "disabled" : ""}`}</p>;
}

/** The administration entries of the agent menu, by id (placement and access). */
function PlacementProbe() {
  const { sections } = useAgentActions(PACKAGE_ID);
  const entries = sections?.flatMap((section) => section.entries) ?? [];
  const ids = entries.map((entry) => entry.id);
  const access = entries.find((entry) => entry.id === "manage-access")?.to;
  return (
    <p>{`|${ids.filter((id) => /activate|manage-access/.test(id)).join("|")}|${access ?? ""}`}</p>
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
    paginatedRunsKeys.list("org_1", ACROSS_SPACES, {
      endpoint: `/agents/${PACKAGE_ID}/runs`,
      status,
      limit,
    });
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

const probe = (spanning: boolean, of: AgentDeed, seed: (qc: QueryClient) => void = () => {}) =>
  renderIn(spanning, <DeedProbe of={of} />, (qc) => {
    qc.setQueryData(detailKey("spc_a"), reporter());
    seed(qc);
  });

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

describe("« Lancer » in the agent menu", () => {
  /** The entries of the menu's « Exécution » group, by id. */
  function ExecutionProbe() {
    const { sections } = useAgentActions(PACKAGE_ID);
    const run = sections?.find((section) => section.group === "execution");
    return <p>{run?.entries.map((e) => `${e.id}${e.reason ? "!" : ""}`).join(",")}</p>;
  }
  const chatSpaces = [testSpace("spc_a", [...DEEDS, "chat:read", "chat:write", "mcp:read"])];
  const execution = (over: Parameters<typeof reporter>[0]) => {
    const features = window.__APP_CONFIG__.features as { chat?: boolean };
    features.chat = true;
    try {
      const qc = memberSpaceClient(chatSpaces);
      qc.setQueryData(
        detailKey("spc_a"),
        reporter({ active: true, space_ids: ["spc_a"], ...over }),
      );
      return renderInSpace(<ExecutionProbe />, { spanning: false, queryClient: qc });
    } finally {
      delete features.chat;
    }
  };

  it("stands above « Lancer avec options » where the main button is « Discuter »", () => {
    expect(execution({ interaction_mode: "conversation" })).toContain("<p>run,run-options");
  });

  it("keeps the reason that holds the run back, which does not hold the chat back", () => {
    expect(execution({ interaction_mode: "conversation", prompt: "" })).toContain("<p>run!,");
  });

  it("is absent where the main button is « Lancer »", () => {
    expect(execution({ interaction_mode: null })).toContain("<p>run-options");
  });
});

describe("the agent's deeds across spaces", () => {
  it("are offered while one space takes them, never greyed for want of a chosen space", () => {
    expect(probe(true, "runWithOptions")).toContain("<p>true|</p>");
    // Studio alone grants writing schedules: the one space the step leaves.
    expect(probe(true, "addSchedule")).toContain("<p>true|</p>");
  });

  it("offer no schedule where no space grants writing one", () => {
    const html = renderIn(true, <DeedProbe of="addSchedule" />, (qc) => {
      qc.setQueryData(detailKey("spc_a"), reporter({ space_ids: ["spc_c"] }));
    });
    expect(html).toContain("<p>false|disabled</p>");
  });

  it("CONTROL: act in the working space under their own label in one space", () => {
    expect(probe(false, "runWithOptions")).toContain("<p>true|</p>");
    expect(probe(false, "addSchedule")).toContain("<p>false|</p>");
  });

  it("offer « Supprimer les runs » where runs may be deleted and none is in flight", () => {
    // Runs in Studio and Coffre may be deleted; Coffre has one in flight.
    const html = probe(true, "clearRuns", (qc) =>
      seedRuns(qc, { latest: ["spc_c"], inFlight: ["spc_c"] }),
    );
    expect(html).toContain("<p>true|</p>");
  });

  it("can clear a switched-off placement when another space fills the first page of running runs", () => {
    const html = probe(true, "clearRuns", (qc) => {
      qc.setQueryData(detailKey("spc_a"), reporter({ space_ids: ["spc_c"] }));
      seedRuns(qc, { latest: ["spc_b"], inFlight: Array(25).fill("spc_c"), hasMore: true });
    });
    expect(html).toContain("<p>true|</p>");
  });

  it("hold « Supprimer les runs » back while every such space has a run in flight", () => {
    const html = probe(true, "clearRuns", (qc) =>
      seedRuns(qc, { latest: ["spc_b"], inFlight: ["spc_b", "spc_c"] }),
    );
    expect(html).toContain("|disabled</p>");
  });

  it("offer no « Supprimer les runs » for an agent that never ran, whatever the hidden space says", () => {
    expect(probe(true, "clearRuns", (qc) => seedRuns(qc, { latest: [], inFlight: [] }))).toContain(
      "<p>false|</p>",
    );
  });

  it("offer « Supprimer les mémoires » in the spaces that hold memory and grant deleting it", () => {
    expect(probe(true, "clearMemories", (qc) => seedMemories(qc, ["spc_b", "spc_b"]))).toContain(
      "<p>true|</p>",
    );
    expect(probe(true, "clearMemories", (qc) => seedMemories(qc, []))).toContain("<p>false|</p>");
  });
});

describe("« Activer » / « Désactiver » (spec §6.2)", () => {
  /** The menu's administration entries in the space the page reads the agent in, both libraries answering for it. */
  const placementProbe = (spanning: boolean, readSpace: string, library = LIBRARY) =>
    renderIn(
      spanning,
      <PlacementProbe />,
      (qc) => {
        qc.setQueryData(detailKey(readSpace), reporter());
        qc.setQueryData(
          $api.queryOptions("get", "/api/spaces/{id}/library", {
            params: { path: { id: readSpace }, header: { "X-Org-Id": "org_1" } },
          }).queryKey,
          library,
        );
        qc.setQueryData(
          $api.queryOptions("get", "/api/library", { params: { header: { "X-Org-Id": "org_1" } } })
            .queryKey,
          library,
        );
      },
      { readSpace },
    );

  it("leaves « Activer » to the page's band where it is off, never offered where it runs", () => {
    // Atelier holds it switched off: the band (`PackageOffHereAlert`) carries « Activer », the
    // menu does not repeat it. Studio runs it.
    expect(placementProbe(false, "spc_a")).not.toContain("|activate|");
    expect(placementProbe(false, "spc_b")).not.toContain("|activate|");
  });

  it("switches off the working space's placement where it runs and the verdict there allows it", () => {
    expect(placementProbe(false, "spc_b")).toContain("|deactivate|");
    // Off in Atelier: nothing to switch off.
    expect(placementProbe(false, "spc_a")).not.toContain("|deactivate|");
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
    expect(placementProbe(false, "spc_b", refused)).not.toContain("|deactivate|");
  });

  it("gives way, across spaces, to one « Gérer l'accès » entry linking to the sheet's « Accès » tab", () => {
    const html = placementProbe(true, "spc_a");
    expect(html).toContain("|manage-access|");
    expect(html).toContain("/packages/@acme/reporter#access");
    expect(html).not.toContain("activate");
    expect(placementProbe(true, "spc_b")).toContain("|manage-access|");
    // CONTROL: no such entry in one space.
    expect(placementProbe(false, "spc_a")).not.toContain("manage-access");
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
    const html = renderIn(true, <AgentPageButton packageId={PACKAGE_ID} />, seedDetail);
    expect(button(html)).not.toContain('disabled=""');
    expect(html).not.toContain(i18n.t("detail.titleNotActive", { ns: "agents" }));
  });

  it("is held back, saying so, when the agent is active in none of the reader's spaces", () => {
    const html = renderIn(true, <AgentPageButton packageId={PACKAGE_ID} />, (qc) =>
      qc.setQueryData(detailKey("spc_a"), reporter({ space_ids: [] })),
    );
    expect(button(html)).toContain('disabled=""');
    expect(html).toContain(i18n.t("detail.titleNotActiveAcross", { ns: "agents" }));
  });

  const label = (html: string) => button(html).match(/title="([^"]*)"/)?.[1] ?? null;

  it("CONTROL: reads plain « Lancer » with a space selected", () => {
    const html = renderIn(false, <AgentPageButton packageId={PACKAGE_ID} />, (qc) =>
      qc.setQueryData(detailKey("spc_a"), reporter({ active: true, space_ids: ["spc_a"] })),
    );
    expect(label(html)).toBe(i18n.t("detail.run", { ns: "agents" }));
  });

  it("CONTROL: is held back in one space, the working space being named", () => {
    const html = renderIn(false, <AgentPageButton packageId={PACKAGE_ID} />, seedDetail);
    expect(button(html)).toContain('disabled=""');
  });
});
