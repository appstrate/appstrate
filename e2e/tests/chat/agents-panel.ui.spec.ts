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
  const { treeReads } = await stubRunTree(page, defaultSpaceId);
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
  await report.click();
  await expect(lead).toHaveAttribute("aria-expanded", "false");
  await expect(agent("Fiche fournisseur, sous-agent de niveau 2")).toBeVisible();
  await expect.poll(() => transcripts).toEqual(["veille", "rapport"]);
  await agent("Revenir à Veille concurrentielle").click();
  await expect(lead).toHaveAttribute("aria-expanded", "true");
  await expect(lead).toBeFocused();
  expect(treeReads).toEqual(["veille"]);
});

test("a running agent keeps its full name beside its sub-agents failed and in flight", async ({
  authedPage: page,
  browserCtx,
  orgOnlyClient,
}) => {
  const { orgId, defaultSpaceId } = browserCtx.org;
  const created = await orgOnlyClient.post(`/orgs/${orgId}/chat/sessions`, { title: "En cours" });
  expect(created.status()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  await mockTranscript(page, orgId, id, CALL);
  await stubRunTree(page, defaultSpaceId, {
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
  await page.goto(addressesOf(browserCtx.org).chat(ALL_SPACES, id));
  await page.getByRole("button", { name: "Afficher le contexte" }).click();

  const nameIsWhole = async (tab: string) => {
    const name = page
      .getByRole("tabpanel", { name: tab })
      .getByText(/^Veille concurrentielle/)
      .first();
    await expect(name).toBeVisible();
    // Where the name's own text ends, against the box that cuts it: the number after it may be cut.
    const [end, edge] = await name.evaluate((box) => {
      const text = document.createRange();
      text.selectNodeContents(box.firstChild!);
      return [text.getBoundingClientRect().right, box.getBoundingClientRect().right];
    });
    expect(end).toBeLessThanOrEqual(edge + 0.5);
  };
  await nameIsWhole("Résumé");
  await page.getByRole("tab", { name: "Agents" }).click();
  await nameIsWhole("Agents");
});
