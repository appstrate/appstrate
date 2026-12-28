// SPDX-License-Identifier: Apache-2.0

/**
 * What the Journal of a run says of the runs it launched, and what its calls keep in view: the band
 * of those that go, their agents' tiles, their files, the cards of a call.
 */

import { describe, expect, it } from "bun:test";
import { act } from "react";
import type { EnrichedRun, RunUpdateEvent } from "@appstrate/shared-types";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";
import { nameOf } from "../../test/mount-node.tsx";

const container = installPlainDocument();
installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { handleSSEMessage } = await import("../../hooks/use-global-run-sync.ts");
const { runTreeKeys } = await import("../../lib/query-keys.ts");
const { fileFixture } = await import("../../test/render.tsx");
const { makeRun, makeSubRuns } = await import("../../test/run-fixture.ts");
const { message, runPage, said } = await import("../../test/run-page.tsx");
const { SidePanel } = await import("../../components/side-panel/side-panel.tsx");
const { SubRunsPill } = await import("../../components/sub-runs-pill.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const { view } = runPage(container);
type Page = Awaited<ReturnType<typeof view>>;

const ALL = ["runs:read", "agents:read", "agents:run", "files:read"];
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
/** Run `name`, which run `run_1` launched, or one below it. */
const sub = (name: string, over: Partial<EnrichedRun> = {}) =>
  makeRun({
    id: `run_${name}`,
    runNumber: 90,
    packageId: `@acme/${name}`,
    agent_name: name,
    spaceId: "spc_a",
    root_run_id: "run_1",
    origin_run_id: "run_1",
    message_session_id: null,
    status: "running",
    started_at: minutesAgo(3),
    duration: null,
    tool_call_count: 0,
    file_counts: { input: 0, output: 0 },
    ...over,
  });
const GOING = message(1, null, {
  status: "running",
  duration: null,
  sub_runs: makeSubRuns({ total: 1, active: 1 }),
});

/** A call and what it answered; one that launched run `launched` says so. */
const call = (
  id: number,
  name: string,
  args: object,
  { response = {}, failed = false, launched = "", acted = ["spc_a"] } = {},
) => [
  {
    ...said("", `${id}0`),
    parts: [
      { type: "tool_call", id: `c${id}`, name: `appstrate_platform__${name}`, arguments: args },
    ],
  },
  ...(launched
    ? [
        {
          id: `${id}1`,
          turn_id: "t",
          kind: "step",
          type: "run_launched",
          level: "info",
          data: {
            tool_call_id: `c${id}`,
            runId: `run_${launched}`,
            spaceId: "spc_a",
            packageId: `@acme/${launched}`,
          },
        },
      ]
    : []),
  {
    ...said("", `${id}2`),
    role: "tool",
    parts: [
      {
        type: "tool_call_response",
        id: `c${id}`,
        response: launched ? { id: `run_${launched}`, status: "pending" } : response,
        is_error: failed,
        acted_space_ids: acted,
      },
    ],
  },
];
const launch = (id: number, launched: string) =>
  call(id, "start_run", { scope: "@acme", name: launched, wait: 0 }, { launched });

const band = (page: Page) => page.byTestId("running-sub-runs")[0];
const bandLinks = (page: Page) =>
  page
    .elements()
    .filter(({ tagName, attributes }) => tagName === "A" && attributes.has("aria-describedby"))
    .map(({ attributes }) => attributes.get("href"));
const inBand = (page: Page) => page.names().filter((name) => /^(Détails|Voir )/.test(name));
/** The tree of `run_1`, read again after an event of one of its runs. */
const readAgain = (page: Page, tree: EnrichedRun[]) =>
  act(async () => page.queryClient.setQueryData(runTreeKeys.of("org_1", "run_1"), tree));
const runAt = (space: string, name: string) =>
  `/o/acme/s/${space}/agents/@acme/${name}/runs/run_${name}`;

describe("the band of the sub-runs that go", () => {
  const FIVE = [
    sub("un", { started_at: minutesAgo(4) }),
    sub("fini", { status: "success", started_at: minutesAgo(50) }),
    sub("deux", {
      origin_run_id: "run_un",
      started_at: minutesAgo(7),
      origin_run: {
        id: "run_un",
        runNumber: 90,
        status: "running",
        spaceId: "spc_a",
        packageId: "@acme/un",
        agent_name: "un",
        package_ephemeral: false,
      },
    }),
    sub("trois", { spaceId: "spc_b" }),
    sub("quatre", { status: "pending", started_at: null }),
  ];

  it("says the title's own number, every level counted, and since the first of them", async () => {
    const page = await view([GOING], { permissions: ALL, tree: FIVE });
    expect(page.propsOf(SubRunsPill)[0]!.subRuns).toMatchObject({ total: 5, active: 4 });
    expect(nameOf(band(page)!)).toBe("4 sous-runs en cours");
    expect(band(page)!.textContent).toMatch(/^4 sous-runs en cours7\s+min/);
    expect(page.reads.filter((read) => read.startsWith("tree"))).toEqual(["tree run_1"]);
    expect(page.byTestId("exchange-message")).toHaveLength(1);
  });

  it("unfolds three of them, each a link to its page, then leads to the whole tree", async () => {
    const page = await view([GOING], { permissions: ALL, tree: FIVE });
    expect(bandLinks(page)).toEqual([]);
    await page.press("Détails");
    await page.settle();
    expect(bandLinks(page)).toEqual([
      runAt("spc_a", "un"),
      runAt("spc_a", "deux"),
      runAt("spc_b", "trois"),
    ]);
    expect(band(page)!.textContent).toContain("dans un");
    await page.press("Voir les 4 sous-runs");
    const [panel] = page.propsOf(SidePanel);
    expect(panel!.open).toBe(true);
    expect((panel!.children as { props: object }).props).toMatchObject({
      tab: "overview",
      pages: [],
    });
    expect(page.address()).toBe("POP run_1");
  });

  it("leads to each on the tab the panel shows, as the lines of the Journal do", async () => {
    const shown = {
      permissions: ALL,
      tree: FIVE,
      transcripts: { run_1: [...launch(1, "un"), said("Lancé", "9")] },
    };
    const page = await view([GOING], { ...shown, rest: "#trace" });
    await page.press("Détails");
    await page.settle();
    const sameTab = `${runAt("spc_a", "un")}#trace`;
    expect(bandLinks(page)[0]).toBe(sameTab);
    expect(page.hrefs().filter((href) => href.startsWith(runAt("spc_a", "un")))).toEqual([
      sameTab,
      sameTab,
    ]);
    // Closed, the panel shows none: a tab named would open it.
    await act(async () => page.propsOf(SidePanel)[0]!.onClose());
    expect(page.hrefs().filter((href) => href.startsWith(runAt("spc_a", "un")))).toEqual([
      runAt("spc_a", "un"),
      runAt("spc_a", "un"),
    ]);
  });

  it("names its runs as their tiles are drawn, off the agents of every space", async () => {
    const agents = [{ id: "@acme/un", display_name: "Premier agent" }];
    const page = await view([GOING], { permissions: ALL, tree: [sub("un")], agents });
    await page.press("Détails");
    await page.settle();
    expect(band(page)!.textContent).toContain("Premier agent#90");
  });

  it("stands alone under a thread nobody may write in", async () => {
    const page = await view([{ ...GOING, can_message: false }], { permissions: ALL, tree: FIVE });
    expect(page.byTestId("exchange-message")).toEqual([]);
    expect(band(page)!.textContent).toContain("4 sous-runs en cours");
  });

  it("leaves with the last of them, and is not there without any, nor for a run that is over", async () => {
    const page = await view([GOING], { permissions: ALL, tree: [sub("un")] });
    expect(band(page)!.textContent).toContain("1 sous-run en cours");
    expect(inBand(page)).toEqual(["Détails"]);
    await readAgain(page, [sub("un", { status: "success" })]);
    await page.settle();
    expect(band(page)).toBeUndefined();

    const none = await view([{ ...GOING, sub_runs: null }], { permissions: ALL });
    expect(band(none)).toBeUndefined();
    expect(none.reads.filter((read) => read.startsWith("tree"))).toEqual([]);
    const over = await view([message(1, null, { sub_runs: GOING.sub_runs })], {
      permissions: ALL,
      tree: [sub("un")],
    });
    expect(band(over)).toBeUndefined();
  });

  it("is the last run's when the page is of another, off its row while its tree is not read", async () => {
    const last = message(2, 1, {
      status: "running",
      sub_runs: makeSubRuns({ total: 6, active: 5 }),
    });
    const page = await view([message(1, null), last], { at: "run_1", permissions: ALL });
    expect(nameOf(band(page)!)).toBe("5 sous-runs en cours");
    expect(inBand(page)).not.toContain("Détails");
    expect(page.reads.filter((read) => read.startsWith("tree"))).toEqual([]);
  });

  it("selects that last run before it shows its tree", async () => {
    const last = message(2, 1, {
      status: "running",
      sub_runs: makeSubRuns({ total: 4, active: 4 }),
    });
    const below = ["un", "deux", "trois", "quatre"].map((name) =>
      sub(name, { root_run_id: "run_2", origin_run_id: "run_2" }),
    );
    const page = await view([message(1, null), last], {
      at: "run_1",
      permissions: ALL,
      whole: true,
      tree: below,
    });
    await page.press("Détails");
    await page.settle();
    await page.press("Voir les 4 sous-runs");
    await page.settle();
    expect(page.address()).toBe("PUSH run_2#overview");
    expect(page.propsOf(SidePanel)[0]!.open).toBe(true);
  });

  it("speaks English too", async () => {
    await i18n.changeLanguage("en");
    try {
      const page = await view([GOING], { permissions: ALL, tree: FIVE });
      expect(nameOf(band(page)!)).toBe("4 sub-runs running");
    } finally {
      await act(async () => void (await i18n.changeLanguage("fr")));
    }
  });
});

describe("the runs a run launched, in its Journal", () => {
  const parent = message(1, null, { sub_runs: makeSubRuns({ total: 3 }) });
  const classesOf = (page: Page, runId: string) => {
    const drawn = page.elements();
    const at = drawn.findIndex(({ attributes }) => attributes.get("data-run-id") === runId);
    return drawn
      .slice(at, at + 6)
      .map(({ attributes }) => attributes.get("class") ?? "")
      .join(" ");
  };

  it("lead with their agent's tile; an inline one, or an agent the reader lacks, with the plain icon", async () => {
    const page = await view([parent], {
      transcripts: {
        run_1: [...launch(1, "connu"), ...launch(2, "inline"), ...launch(3, "parti")],
      },
      tree: [
        sub("connu", { status: "success" }),
        sub("inline", { status: "success", package_ephemeral: true }),
        sub("parti", { status: "success", packageId: null }),
      ],
      agents: [
        { id: "@acme/connu", icon: "lucide:chart-bar", color: "blue" },
        { id: "@acme/inline", icon: "lucide:chart-bar", color: "blue" },
      ],
    });
    expect(classesOf(page, "run_connu")).not.toContain("lucide-bot");
    expect(classesOf(page, "run_connu")).toContain("rounded-sm");
    expect(classesOf(page, "run_inline")).toContain("lucide-bot");
    expect(classesOf(page, "run_parti")).toContain("lucide-bot");
  });

  it("read the agents only where one is drawn", async () => {
    const page = await view([message(1, null)]);
    expect(page.reads).not.toContain("agents");
  });

  const report = fileFixture({ name: "rapport.csv", runId: "run_ecrit", spaceId: "spc_b" });
  const withFiles = {
    transcripts: { run_1: [...launch(1, "ecrit"), ...launch(2, "muet")] },
    tree: [
      sub("ecrit", { status: "success", spaceId: "spc_b", file_counts: { input: 0, output: 1 } }),
      sub("muet", { status: "success" }),
    ],
    files: [report],
  };

  it("keep the files they published under their line; one that published none is asked nothing", async () => {
    const page = await view([parent], withFiles);
    expect(page.said()).toContain("rapport.csv");
    expect(page.reads.filter((read) => read.startsWith("files"))).toEqual(["files run_ecrit"]);
  });

  it("have those the call's own result lists, without waiting for the tree", async () => {
    const ended = { id: "run_ecrit", status: "success", files: [{ id: report.id }] };
    const waited = call(
      1,
      "start_run",
      { scope: "@acme", name: "ecrit" },
      { response: ended, acted: ["spc_b"] },
    );
    const page = await view([parent], { ...withFiles, transcripts: { run_1: waited }, tree: [] });
    expect(page.said()).toContain("rapport.csv");
    expect(page.reads.filter((read) => read.startsWith("files"))).toEqual(["files run_ecrit"]);
  });

  it("open one as a page of the panel, read where it is", async () => {
    const preview = { ...report, capabilities: { ...report.capabilities, preview: true } };
    const page = await view([parent], { ...withFiles, files: [preview] });
    await page.press("Ouvrir: rapport.csv");
    const [panel] = page.propsOf(SidePanel);
    expect(panel!.open).toBe(true);
    expect((panel!.children as { props: object }).props).toMatchObject({
      pages: [{ page: { kind: "file", file: { id: report.id, spaceId: "spc_b" } } }],
    });
  });

  it("show a file as its run publishes it, and all of them once it is over, with nothing reloaded", async () => {
    const files = [report];
    const tree = [sub("ecrit"), sub("muet")];
    const page = await view([{ ...GOING, sub_runs: makeSubRuns({ total: 2, active: 2 }) }], {
      ...withFiles,
      files,
      tree,
    });
    expect(page.said()).not.toContain("rapport.csv");
    await readAgain(page, [sub("ecrit", { file_counts: { input: 0, output: 1 } }), sub("muet")]);
    await page.settle();
    expect(page.said()).toContain("rapport.csv");
    files.push(fileFixture({ ...report, id: "file_2", name: "annexe.csv" }));
    const ended = {
      operation: "UPDATE",
      id: "run_ecrit",
      packageId: "@acme/ecrit",
      status: "success",
      userId: "usr_me",
      endUserId: null,
      orgId: "org_1",
      spaceId: "spc_a",
      scheduleId: null,
      rootRunId: "run_1",
      previousResponseId: null,
      conversationId: null,
      error: null,
      modelError: null,
      startedAt: null,
      completedAt: null,
      duration: null,
    } satisfies RunUpdateEvent;
    await act(async () =>
      handleSSEMessage(
        page.queryClient,
        { schedule() {}, dispose() {} },
        "org_1",
        JSON.stringify(ended),
      ),
    );
    await page.settle();
    expect(page.said()).toContain("annexe.csv");
  });

  it("have news of their files while they go alone: unfolded once over, nothing else is read", async () => {
    const step = { id: "1", turn_id: "t", kind: "step", type: "file_published", level: "info" };
    const unfolded = async (status: "success" | "running") => {
      const page = await view([parent], {
        ...withFiles,
        transcripts: {
          ...withFiles.transcripts,
          run_ecrit: [{ ...step, data: { file_id: report.id, name: report.name } }],
        },
        tree: [{ ...withFiles.tree[0]!, status }, withFiles.tree[1]!],
      });
      const before = page.reads.length;
      await page.press("ecrit");
      await page.settle();
      return page.reads.slice(before);
    };
    expect(await unfolded("success")).toEqual(["transcript run_ecrit"]);
    expect(await unfolded("running")).toContain("files run_ecrit");
  });

  it("say once that their files are not the reader's to see, and ask for none", async () => {
    const published = { status: "success", file_counts: { input: 0, output: 2 } } as const;
    const page = await view([parent], {
      ...withFiles,
      permissions: ["runs:read", "agents:read"],
      tree: [sub("ecrit", published), sub("muet", published)],
    });
    expect(page.said().match(/Indisponible dans/g)).toHaveLength(1);
    expect(page.reads.filter((read) => read.startsWith("files"))).toEqual([]);
    const own = await view([{ ...parent, file_counts: { input: 0, output: 1 } }], {
      ...withFiles,
      permissions: ["runs:read", "agents:read"],
      tree: [sub("ecrit", published), sub("muet", published)],
    });
    expect(own.said().match(/Indisponible dans/g)).toHaveLength(1);
  });
});

describe("what a call of a run keeps in view", () => {
  const drawn = (entries: unknown[], shown: Parameters<typeof view>[1] = {}) =>
    view([message(1, null)], { permissions: ALL, transcripts: { run_1: entries }, ...shown });
  const created = (acted = ["spc_a"]) =>
    call(
      1,
      "invoke_operation",
      { operation_id: "createAgent" },
      { response: { status: 201, body: { id: "@acme/triage" } }, acted },
    );
  const wrote = (id: number, name: string, args: object, memory: object) =>
    call(id, name, args, { response: { content: [{ type: "text", text: "ok" }], memory } });

  it("is the link to the package it created, in the call's space", async () => {
    const page = await drawn(created(["spc_b"]));
    expect(page.said()).toContain("Ouvrir le package créé@acme/triage");
    expect(page.hrefs()).toContain("/o/acme/s/spc_b/agents/@acme/triage");
    const unseen = await drawn(created(["spc_b"]), { elsewhere: ["runs:read"] });
    expect(unseen.said()).not.toContain("Ouvrir le package créé");
  });

  it("is the skill it read, with nothing to pin", async () => {
    const uri = "skill://spc_a/acme/tone/brand-tone/SKILL.md";
    const page = await drawn([
      ...call(1, "read", { uri }),
      ...call(2, "read_resource", { uri }, { failed: true }),
    ]);
    const cards = page.byTestId("skill-load");
    expect(cards.map(({ textContent }) => textContent)).toEqual([
      "brand-toneCompétence brand-tone lue",
      "brand-toneLecture impossibleCompétence brand-tone : lecture impossible",
    ]);
    expect(page.names().filter((name) => name.startsWith("Épingler"))).toEqual([]);
  });

  it("is one line per memory it wrote, in words, never a stored value, with nothing to delete", async () => {
    const page = await drawn([
      ...wrote(
        1,
        "note",
        { content: "Le client\nveut un PDF" },
        { id: 1, key: null, action: "written" },
      ),
      ...wrote(2, "note", { content: "Autre" }, { id: 2, key: null, action: "written" }),
      ...wrote(
        3,
        "pin",
        { key: "checkpoint", content: { curseur: 12 } },
        { id: 3, key: "checkpoint", action: "changed" },
      ),
      ...wrote(4, "edit_note", { id: 1, delete: true }, { id: 1, key: null, action: "deleted" }),
      ...call(5, "note", { content: "Refusé" }, { failed: true, response: { content: [] } }),
    ]);
    expect(page.said()).toContain(
      "Retenu · Le client veut un PDFRetenu · AutreSouvenir modifié · checkpointSouvenir supprimé",
    );
    expect(page.said()).not.toContain("curseur");
    expect(page.said()).not.toContain("Retenu · Refusé");
    expect(page.byTestId("memory-delete")).toEqual([]);
  });

  it("is neither a connection to make nor a settings proposal", async () => {
    const page = await drawn([
      ...call(
        1,
        "invoke_operation",
        { operation_id: "initiateIntegrationConnect", path_params: { packageId: "@acme/gmail" } },
        { response: { status: 200, body: { auth_url: "https://exemple.test/connect" } } },
      ),
      ...call(2, "propose_settings", {}, { response: { proposal_id: "prop_1" } }),
    ]);
    expect(page.hrefs().filter((href) => href.includes("connect"))).toEqual([]);
    expect(page.said()).not.toMatch(/Connecter|Proposition/);
    expect(page.said()).toContain("2 actions");
  });
});
