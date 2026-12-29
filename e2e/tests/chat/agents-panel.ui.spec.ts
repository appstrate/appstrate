// SPDX-License-Identifier: Apache-2.0

/** The Agents tab of a conversation's panel: a chevron unfolds, a line opens the agent's page, which leads back. */

import type { Page } from "@playwright/test";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import { ALL_SPACES, addressesOf } from "../../helpers/addresses.ts";
import {
  assistantText,
  mockRunTranscript,
  mockTranscript,
  toolCallEntry,
  toolResultEntry,
  userEntry,
} from "../../helpers/chat-transcript.ts";
import type { createOrgOnlyClient } from "../../helpers/api-client.ts";
import { stubRunTree } from "../../helpers/run-tree.ts";
import type { OrgResult } from "../../helpers/seed.ts";

const PANEL = "Contexte de la conversation";

const CALL = [
  userEntry(1, "Compare les fournisseurs"),
  toolCallEntry(2, { id: "call_1", name: "read_page", arguments: {} }),
  toolResultEntry(3, "call_1", { ok: true }),
];

interface PanelFixtures {
  page: Page;
  browserCtx: { org: OrgResult };
  orgOnlyClient: ReturnType<typeof createOrgOnlyClient>;
}
type Stub = Awaited<ReturnType<typeof stubRunTree>>;

/** The runs whose transcript the page asks for, in order. */
function transcriptReads(page: Page): string[] {
  const reads: string[] = [];
  page.on("request", (request) => {
    const id = /\/api\/runs\/([^/]+)\/transcript/.exec(request.url())?.[1];
    if (id && !reads.includes(id)) reads.push(id);
  });
  return reads;
}

/** A conversation whose panel is open, its runs answered by {@link stubRunTree}, itself once `read`. */
async function openPanel(
  { page, browserCtx, orgOnlyClient }: PanelFixtures,
  title: string,
  lead: Parameters<typeof stubRunTree>[2] = {},
  add: (runs: Stub["runs"]) => void = () => {},
  read = Promise.resolve(),
) {
  const { orgId, defaultSpaceId } = browserCtx.org;
  const created = await orgOnlyClient.post(`/orgs/${orgId}/chat/sessions`, { title });
  expect(created.status()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  await mockTranscript(page, orgId, id, [...CALL, assistantText(4, "Voici la comparaison.")]);
  await page.route(`**/chat/sessions/${id}/transcript*`, async (route) => {
    await read;
    await route.fallback();
  });
  for (const run of ["veille", "rapport", "fiche"]) await mockRunTranscript(page, run, CALL);
  const stub = await stubRunTree(page, defaultSpaceId, lead);
  add(stub.runs);
  await page.goto(addressesOf(browserCtx.org).chat(ALL_SPACES, id));
  await page.getByRole("button", { name: "Afficher le contexte" }).click();
  const panel = page.getByRole("complementary", { name: PANEL });
  return {
    ...stub,
    panel,
    line: (name: string) => panel.getByRole("button", { name, exact: true }),
  };
}

test("a chevron unfolds, a line opens the agent's page, and the way back finds the list as it was", async ({
  authedPage: page,
  browserCtx,
  orgOnlyClient,
}) => {
  const transcripts = transcriptReads(page);
  const { panel, line, treeReads } = await openPanel(
    { page, browserCtx, orgOnlyClient },
    "Fournisseurs",
    { result: { output: { resume: "Trois fournisseurs comparés.", prix: 1200 } } },
  );
  // Nobody chose: it opens on the first tab that holds something.
  await expect(panel.getByRole("tab", { name: /^Agents 5/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(panel.getByText("2 lancements", { exact: true })).toBeVisible();
  const lead = line("Veille concurrentielle #42");
  await expect(lead).toBeVisible();
  expect(treeReads).toEqual([]);

  // From its line, Tab reaches the button unfolding its sub-agents: the tree alone is read.
  await lead.focus();
  await page.keyboard.press("Tab");
  const chevron = line("Afficher les sous-agents de Veille concurrentielle");
  await expect(chevron).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(chevron).toHaveAttribute("aria-expanded", "true");
  const report = line("Rapport comparatif #16");
  await expect(report).toBeVisible();
  await expect(line("Recherche web #119")).toHaveAccessibleDescription(/^échoué · /i);
  expect(treeReads).toEqual(["veille"]);
  expect(transcripts).toEqual([]);

  // A sub-agent's page, then the page of the one below it: each way back names what is under it.
  await report.press("Enter");
  await expect(line("Retour : Agents")).toBeFocused();
  await expect(panel.getByRole("heading", { name: "Rapport comparatif #16" })).toBeVisible();
  await expect.poll(() => transcripts).toEqual(["rapport"]);
  const below = panel.getByRole("link", { name: /^Fiche fournisseur/ });
  await below.press("Enter");
  await expect(line("Retour : Rapport comparatif #16")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(below).toBeFocused();
  await line("Retour : Agents").press("Enter");
  await expect(report).toBeFocused();
  await expect(chevron).toHaveAttribute("aria-expanded", "true");
  expect(treeReads).toEqual(["veille"]);

  // The panel is narrow on a wide screen too: a result reads in one column.
  await lead.click();
  await panel.getByRole("tab", { name: "Résultats" }).click();
  await expect(panel.getByText("prix", { exact: true })).toBeVisible();
  const [first, second] = await Promise.all(
    ["resume", "prix"].map((key) => panel.getByText(key, { exact: true }).boundingBox()),
  );
  expect(second!.x).toBe(first!.x);
  expect(second!.y).toBeGreaterThan(first!.y);
});

test("a conversation read while the person is in the panel leaves them there", async ({
  authedPage: page,
  browserCtx,
  orgOnlyClient,
}) => {
  let read = () => {};
  const held = new Promise<void>((resolve) => (read = resolve));
  const fixtures = { page, browserCtx, orgOnlyClient };
  const { panel } = await openPanel(fixtures, "Focus", {}, () => {}, held);
  const tab = panel.getByRole("tab", { name: "Infos" });
  await tab.click();
  await expect(tab).toBeFocused();
  const composer = page.getByRole("main").locator("[contenteditable]");
  await expect(composer).toHaveCount(0);

  read();
  await expect(composer).toBeVisible();
  // Past the frame in which the composer takes the focus.
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  await expect(tab).toBeFocused();
});

test("the Trace opens from under a reply, and a call of it leads to the next and to the thread", async ({
  authedPage: page,
  browserCtx,
  orgOnlyClient,
}) => {
  const { panel, line } = await openPanel({ page, browserCtx, orgOnlyClient }, "Trace");
  const thread = page.getByRole("main");
  const trace = thread.getByRole("button", { name: "Trace", exact: true });
  await expect(trace).not.toHaveAttribute("aria-current");
  await trace.click();
  await expect(panel.getByRole("tab", { name: "Trace", selected: true })).toBeVisible();
  await expect(trace).toHaveAttribute("aria-current", "true");
  await expect(panel.getByRole("heading", { name: "Réponse 1" })).toBeVisible();
  const received = panel.getByRole("button", { name: "Message reçu par l’assistant" });
  await expect(received).toHaveAttribute("aria-expanded", "false");

  await panel.getByRole("button", { name: /read_page/ }).click();
  await expect(line("Retour : Trace")).toBeFocused();
  await expect(panel.getByRole("button", { name: "Copier l’entrée" })).toBeVisible();
  await line("Voir dans le fil").click();
  await expect(thread.getByRole("button", { name: /read_page/ })).toBeInViewport();
  await line("Retour : Trace").click();
  await expect(received).toBeVisible();

  // A call of the thread opens over the same tab, and takes the focus.
  await panel.getByRole("tab", { name: "Infos" }).click();
  await thread.getByRole("button", { name: /read_page/ }).click();
  await expect(line("Retour : Trace")).toBeFocused();
});

test("an agent's page holds the tabs of its run's, its tree leading to the agents below it", async ({
  authedPage: page,
  browserCtx,
  orgOnlyClient,
}) => {
  const { panel, line } = await openPanel({ page, browserCtx, orgOnlyClient }, "Onglets");
  await line("Veille concurrentielle #42").click();
  const tabs = panel.getByRole("tablist", { name: "Veille concurrentielle #42" });
  await expect(tabs.getByRole("tab")).toHaveText(["Vue d’ensemble", "Résultats", "Trace"]);
  await tabs.getByRole("tab", { name: "Trace" }).click();
  await panel.getByRole("button", { name: /read_page/ }).click();
  await expect(line("Retour : Veille concurrentielle #42")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(tabs.getByRole("tab", { name: "Trace" })).toHaveAttribute("aria-selected", "true");

  await tabs.getByRole("tab", { name: "Vue d’ensemble" }).click();
  const address = page.url();
  await panel.getByRole("link", { name: /^Rapport comparatif/ }).click();
  await expect(panel.getByRole("heading", { name: "Rapport comparatif #16" })).toBeVisible();
  expect(page.url()).toBe(address);
});

test("« Infos » divides the cost, and a share leads to its agents", async ({
  authedPage: page,
  browserCtx,
  orgOnlyClient,
}) => {
  const { panel } = await openPanel({ page, browserCtx, orgOnlyClient }, "Coûts");
  await panel.getByRole("tab", { name: "Infos" }).click();
  const cost = panel.getByRole("region", { name: "Coût estimé" });
  await expect(cost.getByRole("listitem")).toHaveText([
    /^Assistant/,
    /^2 agents lancés0,0200/,
    /^3 sous-agents0,0300/,
  ]);
  await cost.getByRole("button", { name: "3 sous-agents" }).press("Enter");
  // The share went with its tab: the focus is on the one that opened, not lost.
  const agents = panel.getByRole("tab", { name: /^Agents/, selected: true });
  await expect(agents).toBeFocused();
});

test("the panel stands beside the page, covers it once enlarged, and gives the focus back", async ({
  authedPage: page,
  browserCtx,
  orgOnlyClient,
}) => {
  const { panel, line } = await openPanel({ page, browserCtx, orgOnlyClient }, "Agrandi");
  const main = page.locator("main");
  const box = async (at: typeof main) => (await at.boundingBox())!;
  const open = page.getByRole("button", { name: "Afficher le contexte" });
  // Its button is gone, and the focus is in the panel.
  await expect(open).toHaveCount(0);
  await expect(panel).toBeFocused();

  // From the top of the window to its bottom, the page in what it leaves.
  const viewport = page.viewportSize()!;
  const docked = { x: viewport.width - 400, y: 0, width: 400, height: viewport.height };
  await expect.poll(() => box(panel)).toEqual(docked);
  await expect.poll(async () => (await box(main)).x + (await box(main)).width).toBe(docked.x);
  const page0 = await box(main);

  // Enlarged: the page under it does not move, and is out of reach.
  await line("Agrandir le panneau").click();
  await expect.poll(async () => (await box(panel)).x).toBe(page0.x);
  expect(await box(main)).toEqual(page0);
  await expect(main).toHaveAttribute("inert");
  await expect(panel.getByText("Agrandi", { exact: true })).toBeVisible();

  // "See in the thread" goes back to the normal size first.
  await line("Réduire").click();
  await expect(line("Agrandir le panneau")).toBeFocused();
  await main.getByRole("button", { name: "1 action", exact: true }).click();
  const call = main.getByRole("button", { name: /read_page/ });
  await call.click();
  await line("Agrandir le panneau").click();
  await expect(main).toHaveAttribute("inert");
  await line("Voir dans le fil").click();
  await expect(line("Agrandir le panneau")).toBeVisible();
  await expect(main).not.toHaveAttribute("inert");
  await expect(call).toBeInViewport();

  // Closed from its enlarged size, the button that opens it is back with the focus.
  await line("Agrandir le panneau").click();
  await line("Fermer le panneau").click();
  await expect(open).toBeFocused();
  await expect.poll(async () => (await box(main)).width).toBe(viewport.width - page0.x);
  await open.click();
  await expect(line("Agrandir le panneau")).toBeVisible();
});

test("an agent takes two lines, whatever its name and its facts, down to a phone", async ({
  authedPage: page,
  browserCtx,
  orgOnlyClient,
}) => {
  const long = "Brouillon de réponse aux fournisseurs retenus";
  await openPanel(
    { page, browserCtx, orgOnlyClient },
    "En cours",
    {
      status: "running",
      started_at: new Date().toISOString(),
      completed_at: null,
      duration: null,
      sub_runs: {
        total: 5,
        active: 4,
        failed: 1,
        cost: 0.1,
        cost_pricing_status: "priced",
        tool_call_count: 9,
      },
    },
    (runs) => {
      runs.find((run) => run.id === "brouillon")!.agent_name = long;
    },
  );
  // A column beside the thread, then a sheet on a phone: the page swaps one for the other once it has
  // seen the new width. Read in the container of its width, a line is never the one going away.
  for (const [width, container] of [
    [1280, "complementary"],
    [390, "dialog"],
  ] as const) {
    await page.setViewportSize({ width, height: 844 });
    const panel = page.getByRole(container, { name: PANEL });
    const heights = await Promise.all(
      [/^Veille concurrentielle/, long].map(async (name) => {
        const opener = panel.getByRole("button", { name });
        await expect(opener).toBeVisible();
        return (await opener.boundingBox())!.height;
      }),
    );
    expect(heights).toEqual([52, 52]);
  }
});
