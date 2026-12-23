// SPDX-License-Identifier: Apache-2.0

/** The Agents tab of a conversation's panel: its tree unfolds, an agent opens in place and leads back. */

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
import { stubRunTree } from "../../helpers/run-tree.ts";

const CALL = [
  userEntry(1, "Compare les fournisseurs"),
  toolCallEntry(2, { id: "call_1", name: "read_page", arguments: {} }),
  toolResultEntry(3, "call_1", { ok: true }),
];

/** The runs whose transcript the page asks for, in order. */
function transcriptReads(page: Page): string[] {
  const reads: string[] = [];
  page.on("request", (request) => {
    const id = /\/api\/runs\/([^/]+)\/transcript/.exec(request.url())?.[1];
    if (id && !reads.includes(id)) reads.push(id);
  });
  return reads;
}

test("the agents tab unfolds with the keyboard, opens an agent in place and leads back", async ({
  authedPage: page,
  browserCtx,
  orgOnlyClient,
}) => {
  const { orgId, defaultSpaceId } = browserCtx.org;
  const created = await orgOnlyClient.post(`/orgs/${orgId}/chat/sessions`, {
    title: "Fournisseurs",
  });
  expect(created.status()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  await mockTranscript(page, orgId, id, [...CALL, assistantText(4, "Voici la comparaison.")]);
  for (const run of ["veille", "rapport"]) await mockRunTranscript(page, run, CALL);
  const { treeReads } = await stubRunTree(page, defaultSpaceId, {
    result: { output: { resume: "Trois fournisseurs comparés.", prix: 1200 } },
  });
  const transcripts = transcriptReads(page);

  await page.goto(addressesOf(browserCtx.org).chat(ALL_SPACES, id));
  await page.getByRole("button", { name: "Afficher le contexte" }).click();
  await page.getByRole("tab", { name: "Outils" }).click();
  await expect(page.getByText("10 appels faits par 5 agents")).toBeVisible();
  await page.getByRole("button", { name: "Voir dans Agents" }).click();

  const panel = page.getByRole("tabpanel", { name: "Agents" });
  await expect(panel.getByText("5 agents", { exact: true })).toBeVisible();
  const agent = (name: string) => panel.getByRole("button", { name, exact: true });
  const lead = agent("Veille concurrentielle #42, 3 sous-agents, 1 échec");
  await expect(lead).toBeVisible();
  expect(treeReads).toEqual([]);

  // From its line, Tab reaches the button unfolding its sub-agents: the tree alone is read.
  await lead.focus();
  await page.keyboard.press("Tab");
  await expect(agent("Sous-agents de Veille concurrentielle")).toBeFocused();
  await page.keyboard.press("Enter");
  const report = agent("Rapport comparatif #16, sous-agent de niveau 1, 1 sous-agent");
  await expect(report).toBeVisible();
  await expect(agent("Recherche web #119, sous-agent de niveau 1")).toHaveAccessibleDescription(
    /^échoué · /,
  );
  expect(treeReads).toEqual(["veille"]);
  expect(transcripts).toEqual([]);

  // Opened, an agent shows its calls, and the sub-agent opened from there leads back to it.
  await lead.click();
  await expect(lead).toHaveAttribute("aria-expanded", "true");
  await expect(panel.getByRole("button", { name: /^Revenir/ })).toHaveCount(0);
  await expect.poll(() => transcripts).toEqual(["veille"]);
  // The panel is narrow on a wide screen too: its result reads in one column.
  const [first, second] = await Promise.all(
    ["resume", "prix"].map((key) => panel.getByText(key, { exact: true }).boundingBox()),
  );
  expect(second!.x).toBe(first!.x);
  expect(second!.y).toBeGreaterThan(first!.y);
  await report.click();
  await expect(lead).toHaveAttribute("aria-expanded", "false");
  await expect(agent("Fiche fournisseur, sous-agent de niveau 2")).toBeVisible();
  await expect.poll(() => transcripts).toEqual(["veille", "rapport"]);
  await agent("Revenir à Veille concurrentielle").click();
  await expect(lead).toHaveAttribute("aria-expanded", "true");
  await expect(lead).toBeFocused();
  expect(treeReads).toEqual(["veille"]);
});

test("an agent keeps its full name, long or beside its sub-agents failed and in flight", async ({
  authedPage: page,
  browserCtx,
  orgOnlyClient,
}) => {
  const { orgId, defaultSpaceId } = browserCtx.org;
  const created = await orgOnlyClient.post(`/orgs/${orgId}/chat/sessions`, { title: "En cours" });
  expect(created.status()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  await mockTranscript(page, orgId, id, CALL);
  const { runs } = await stubRunTree(page, defaultSpaceId, {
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
  });
  runs.find((run) => run.id === "brouillon")!.agent_name =
    "Brouillon de réponse aux fournisseurs retenus";
  await page.goto(addressesOf(browserCtx.org).chat(ALL_SPACES, id));
  await page.getByRole("button", { name: "Afficher le contexte" }).click();

  const nameIsWhole = async (tab: string, text: RegExp) => {
    const name = page.getByRole("tabpanel", { name: tab }).getByText(text).first();
    await expect(name).toBeVisible();
    // Where the name's own text ends, against the box that cuts it: the number after it may be cut.
    const past = await name.evaluate((own) => {
      let box: Element = own;
      while (getComputedStyle(box).display === "inline") box = box.parentElement!;
      const text = document.createRange();
      text.selectNodeContents(own.firstChild!);
      const [end, edge] = [text.getBoundingClientRect(), box.getBoundingClientRect()];
      return Math.max(end.right - edge.right, end.bottom - edge.bottom);
    });
    expect(past).toBeLessThanOrEqual(0.5);
  };
  await nameIsWhole("Résumé", /^Veille concurrentielle/);
  await page.getByRole("tab", { name: "Agents" }).click();
  await nameIsWhole("Agents", /^Veille concurrentielle/);
  await nameIsWhole("Agents", /^Brouillon de réponse aux fournisseurs retenus/);
});

test("back from a file, an agent whose tree is read again leaves the focus where the reader took it", async ({
  authedPage: page,
  browserCtx,
  orgOnlyClient,
}) => {
  const { orgId, defaultSpaceId } = browserCtx.org;
  const created = await orgOnlyClient.post(`/orgs/${orgId}/chat/sessions`, { title: "Fichier" });
  expect(created.status()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  await mockTranscript(page, orgId, id, CALL);
  await mockRunTranscript(page, "rapport", CALL);
  await stubRunTree(page, defaultSpaceId);
  // The tree waits for the test once asked to: a slow read.
  let release = () => {};
  let held: Promise<void> | undefined;
  await page.route(/\/runs\?.*root_run_id=/, async (route) => {
    await held;
    await route.fallback();
  });
  const file = {
    object: "file",
    id: "file_1",
    uri: "appfile://file_1",
    name: "comparatif.txt",
    spaceId: defaultSpaceId,
    purpose: "agent_output",
    runId: "rapport",
    mime: "text/plain",
    size: 12,
    createdAt: "2026-10-16T10:00:00Z",
    expiresAt: null,
    preview_kind: null,
    capabilities: { metadata: true, preview: false, download: true, keep: false, delete: false },
  };
  await page.route(/\/files\?.*runId=rapport/, (route) =>
    route.fulfill({ json: { object: "list", data: [file], hasMore: false } }),
  );
  await page.route(/\/files\/file_1$/, (route) => route.fulfill({ json: file }));

  await page.clock.install();
  await page.goto(addressesOf(browserCtx.org).chat(ALL_SPACES, id));
  await page.getByRole("button", { name: "Afficher le contexte" }).click();
  await page.getByRole("tab", { name: "Agents" }).click();
  await page.getByRole("button", { name: "Sous-agents de Veille concurrentielle" }).click();
  const report = page.getByRole("button", { name: /^Rapport comparatif #16, sous-agent/ });

  /** Opens the agent's file, and closes it once the cache let go of the tree, its next read held. */
  const readFileAndReturn = async () => {
    await page.getByRole("button", { name: /comparatif\.txt/ }).click();
    await expect(report).toHaveCount(0);
    await page.clock.fastForward("10:00");
    held = new Promise((resolve) => (release = resolve));
    await page.getByRole("button", { name: "Revenir à l’agent" }).click();
    await expect(page.getByRole("tabpanel", { name: "Agents" })).toBeVisible();
    await expect(report).toHaveCount(0);
  };

  await report.click();
  await readFileAndReturn();
  // The reader waited: the line they left takes the focus back.
  release();
  await expect(report).toBeFocused();

  await readFileAndReturn();
  const composer = page.getByRole("textbox").last();
  await composer.click();
  await expect(composer).toBeFocused();
  release();
  await expect(report).toHaveAttribute("aria-expanded", "true");
  await expect(composer).toBeFocused();
});
